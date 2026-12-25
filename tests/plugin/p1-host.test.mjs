// T72 P-1: Host allowlist on /api + 415 on non-JSON /api/pair.
// T70-T round 5: the same rules on /api/tap, and the pluginEndpoint registration.
//
// Runs the REAL plugin/index.js Express app. The plugin is copied into
// a scratch dir under LITGUI_PLUGIN_DEPS (a dir whose node_modules holds
// express@4 + kew) so require() resolves there and _startExpress's
// cloud-config.json write never touches the repo. The controller's
// statusFile/pairDir point at fixtures in that scratch dir, so the real
// tunnel-service paths are never read or written (asserted below).
//
//   LITGUI_PLUGIN_DEPS=<dir> node --test tests/plugin/p1-host.test.mjs

import "./posix-links.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { sealCode } from "../../frontend/src/utils/seal-code.js"; // npm ci --prefix frontend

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
let statusFile;
let pairDir;
let apiBaseFile;
let Controller_;
let LinkWindow;
// T70-T round 5: the Volumio calls a tap may make, logged.
const volumioCalls = [];
// Round 7: a model of stock statemachine.js previous() (lines ~1316-1333 on .26): while playing it
// restarts the track (seek 0, arms previousTrackonPrev for 3 s) only if the active service
// implements seek and no Previous came in the last 3 s; otherwise it goes back a track.
const vm = { uri: "track-1", service: { seek() {} } };
const fakeVolumio = {
  stateMachine: { currentStatus: "play", isVolatile: false, previousTrackonPrev: false },
  volumioGetState: () => ({ status: "play", uri: vm.uri, position: 0, seek: 1000, duration: 300 }),
  volumioPrevious() {
    volumioCalls.push("prev");
    const sm = fakeVolumio.stateMachine;
    if (sm.currentStatus === "play" && !sm.previousTrackonPrev && typeof vm.service.seek === "function") {
      sm.previousTrackonPrev = true;
      setTimeout(() => { sm.previousTrackonPrev = false; }, 3000).unref();
    } else {
      setTimeout(() => { vm.uri = `track-${Number(vm.uri.split("-")[1]) - 1}`; }, 400).unref();
    }
    return vm.prevResult ? vm.prevResult() : undefined;
  },
  volumioPause: () => volumioCalls.push("pause"),
  volumioPlay: () => volumioCalls.push("play"),
  volumioSeek: (s) => volumioCalls.push(`seek(${s})`),
  volumiosetvolume: (v) => volumioCalls.push(`volume(${v})`),
};
// Round 9: the tap queue stays closed until a command's transition resolved; timing checks start
// from an idle queue.
async function tapsIdle() {
  for (let i = 0; i < 100 && (controller.taps.running || controller.taps.queue.length); i++) await new Promise((r) => setTimeout(r, 50));
}
let tapSeq = 0;
const tapId = () => `p1tap${String(++tapSeq).padStart(17, "0")}`;
const tap = (host, body, contentType = "application/json") =>
  request({ method: "POST", urlPath: "/api/tap", host, contentType, body: typeof body === "string" ? body : JSON.stringify(body) });
// The real drop file as this host resolves it (C:\var\lib\... on
// Windows): must be no more present after the suite than before.
const REAL_CODE_FILE = path.resolve("/var/lib/litgui-pair/code");
const realCodeExistedBefore = fs.existsSync(REAL_CODE_FILE);

// origin: the API origin the service advertises (round 8); default the
// fixture api-base, null = a pre-round-8 status without the field.
function setStatus(state, origin = "https://preview.example") {
  if (state === null) fs.rmSync(statusFile, { force: true });
  else fs.writeFileSync(statusFile, JSON.stringify({ state, detail: "", deviceId: "", name: "", ...(origin === null ? {} : { origin }) }));
}
const pairDirEntries = () => fs.readdirSync(pairDir).sort();
const droppedText = () => fs.readlinkSync(path.join(pairDir, "code"));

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
function request({ method = "GET", urlPath, host, contentType, body, origin }) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (host !== undefined) headers.Host = host;
    if (origin !== undefined) headers.Origin = origin;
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

// As the page sends it: the code encrypted to the player's key.
const sealed = (body, key = controller.pairKey.modulus) => {
  const { code, ...rest } = JSON.parse(body);
  return JSON.stringify({ sealed: sealCode(code, key), ...rest });
};
const pair = (host, contentType = "application/json", body = sealed('{"code":"ABCD1234"}')) => {
  controller.pairOpened = []; // the cap per minute has its own test
  return request({ method: "POST", urlPath: "/api/pair", host, contentType, body });
};
const pairCode = (body) => pair("localhost", "application/json", sealed(body));

before(async () => {
  scratch = fs.mkdtempSync(path.join(DEPS, "plugin-"));
  fs.cpSync(pluginSrc, scratch, {
    recursive: true,
    filter: (p) => !p.endsWith(".bak-pre-t72"),
  });
  const require = createRequire(path.join(scratch, "index.js"));
  const Controller = require(path.join(scratch, "index.js"));
  ({ LinkWindow } = require(path.join(scratch, "link-window.js")));
  const noop = () => {};
  Controller_ = Controller;
  controller = new Controller({
    coreCommand: { registerThirdPartyUI: noop, sharedVars: { get: () => "en" }, ...fakeVolumio },
    logger: { info: noop, warn: noop, error: noop },
    configManager: {},
  });
  statusFile = path.join(scratch, "fixture-status.json");
  pairDir = path.join(scratch, "fixture-pair");
  fs.mkdirSync(pairDir);
  controller.statusFile = statusFile;
  controller.pairDir = pairDir;
  controller.linkWindow = new LinkWindow({ openFile: path.join(scratch, "no-hour"), offFile: path.join(scratch, "linking-off") });
  controller.linkWindow.open();
  apiBaseFile = path.join(scratch, "fixture-api-base");
  fs.writeFileSync(apiBaseFile, "https://preview.example \nignored\n");
  controller.apiBaseFile = apiBaseFile;
  port = await freePort();
  controller.port = port;
  controller._startExpress();
  await new Promise((resolve) => {
    if (controller.expressServer.listening) return resolve();
    controller.expressServer.once("listening", resolve);
  });
  while (!controller.pairKey) await new Promise((r) => setTimeout(r, 20));
});

after(async () => {
  await new Promise((resolve) => controller.expressServer.close(resolve));
  fs.rmSync(scratch, { recursive: true, force: true });
  assert.equal(fs.existsSync(REAL_CODE_FILE), realCodeExistedBefore, "real pairing drop file touched");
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
  // Origin matches the (attacker) Host, so if CORS ever ran ahead of
  // the Host guard it would reflect it and answer 204.
  const r = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1", port, method: "OPTIONS", path: "/api/pair", setHost: false,
        headers: { Host: "evil.example:7777", Origin: "http://evil.example:7777" },
      },
      (res) => { res.resume(); res.on("end", () => resolve(res)); }
    );
    req.on("error", reject);
    req.end();
  });
  assert.equal(r.statusCode, 403);
  assert.equal(r.headers["access-control-allow-origin"], undefined);
});

test("only Volumio's own page and this one may call /api from a browser; others are refused unread", async () => {
  const call = (origin, body = "{not json") =>
    request({ method: "POST", urlPath: "/api/pair", host: "192.168.1.20:7777", contentType: "application/json", origin, body });
  for (const origin of ["http://192.168.1.20", "http://192.168.1.20:3000", `http://192.168.1.20:${port}`]) {
    const r = await call(origin);
    assert.equal(r.status, 400, origin); // read, and not JSON
    assert.equal(r.headers["access-control-allow-origin"], origin);
  }
  assert.equal((await call(undefined)).status, 400, "not a browser, or this page's own GET");
  for (const origin of [
    "http://192.168.1.20:8080", "http://192.168.1.20:32400", "https://192.168.1.20", "https://192.168.1.20:3000",
    "http://192.168.1.21:3000", "http://evil.example", "null", "", "file://", "http://192.168.1.20:3000/x",
  ]) {
    for (const r of [await call(origin), await request({ urlPath: "/api/cloud", host: "192.168.1.20:7777", origin })]) {
      if (origin === "") continue; // same as none
      assert.equal(r.status, 403, origin);
      assert.equal(r.headers["access-control-allow-origin"], undefined);
    }
  }
});

test("CORS reflects a cross-port IPv6 same-host origin", async () => {
  const r = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1", port, method: "OPTIONS", path: "/api/pair", setHost: false,
        headers: { Host: "[fe80::1]:7777", Origin: "http://[fe80::1]:3000" },
      },
      (res) => { res.resume(); res.on("end", () => resolve(res)); }
    );
    req.on("error", reject);
    req.end();
  });
  assert.equal(r.statusCode, 204);
  assert.equal(r.headers["access-control-allow-origin"], "http://[fe80::1]:3000");
});

test("CORS does not reflect a different IPv6 host", async () => {
  const r = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1", port, method: "OPTIONS", path: "/api/pair", setHost: false,
        headers: { Host: "[fe80::1]:7777", Origin: "http://[fe80::2]:3000" },
      },
      (res) => { res.resume(); res.on("end", () => resolve(res)); }
    );
    req.on("error", reject);
    req.end();
  });
  assert.equal(r.headers["access-control-allow-origin"], undefined);
});

test("pair: empty JSON POST (no body framing at all) reaches the route's 400, not 415", async () => {
  // Raw socket: neither Content-Length nor Transfer-Encoding, the case
  // where req.is() returns null although application/json is declared.
  setStatus("idle");
  const raw = await new Promise((resolve, reject) => {
    const s = net.connect(port, "127.0.0.1", () => {
      s.end("POST /api/pair HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n");
    });
    let data = "";
    s.on("data", (c) => (data += c));
    s.on("end", () => resolve(data));
    s.on("error", reject);
  });
  setStatus(null);
  assert.match(raw, /^HTTP\/1\.1 400 /, raw.split("\r\n")[0]);
});

test("pair: idle service -> 200, code dropped ONLY in the fixture dir, as text no file read returns", async () => {
  setStatus("idle");
  try {
    const r = await pairCode('{"code":"ab-cd 1234"}');
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(pairDirEntries(), ["code"]);
    assert.equal(droppedText(), "origin https://preview.example\nABCD1234");
    // Volumio's web server returns what opening the path returns: nothing.
    assert.throws(() => fs.readFileSync(path.join(pairDir, "code")), { code: "ENOENT" });
  } finally {
    fs.rmSync(path.join(pairDir, "code"), { force: true });
    setStatus(null);
  }
});

// T72 round 7: the drop is tagged with the service's API base; without a
// usable one there is nothing to tag it with.
for (const [label, content] of [["missing", null], ["not https", "http://preview.example\n"], ["with a path", "https://preview.example/x\n"]]) {
  test(`pair: api-base ${label} -> 409 unavailable, nothing written`, async () => {
    setStatus("idle");
    if (content === null) fs.rmSync(apiBaseFile, { force: true });
    else fs.writeFileSync(apiBaseFile, content);
    try {
      const r = await pair("localhost");
      assert.equal(r.status, 409, r.body);
      assert.equal(JSON.parse(r.body).state, "unavailable");
      assert.deepEqual(pairDirEntries(), []);
    } finally {
      fs.writeFileSync(apiBaseFile, "https://preview.example \nignored\n");
      setStatus(null);
    }
  });
}

// T72 round 8: the service's advertised origin (same status snapshot as
// idle/error) must equal root's api-base; the tag comes from it.
test("pair: installer flipped api-base while the old service still says idle -> 409 transition", async () => {
  setStatus("idle", "https://preview.example");
  fs.writeFileSync(apiBaseFile, "https://litgui.com\n");
  try {
    const r = await pair("localhost");
    assert.equal(r.status, 409, r.body);
    assert.equal(JSON.parse(r.body).state, "transition");
    assert.deepEqual(pairDirEntries(), [], "no code tagged for an origin the running service is not on");
  } finally {
    fs.writeFileSync(apiBaseFile, "https://preview.example \nignored\n");
    setStatus(null);
  }
});

for (const [label, origin] of [["without an origin (pre-round-8 service)", null], ["with an empty origin", ""], ["with a non-string origin", 5]]) {
  test(`pair: status ${label} -> 409 transition, nothing written`, async () => {
    setStatus("error", origin);
    try {
      const r = await pair("localhost");
      assert.equal(r.status, 409, r.body);
      assert.equal(JSON.parse(r.body).state, "transition");
      assert.deepEqual(pairDirEntries(), []);
    } finally {
      setStatus(null);
    }
  });
}

test("pair: client-sent origin must match the snapshot (stale -> 409; same -> 200)", async () => {
  setStatus("idle");
  try {
    const stale = await pairCode('{"code":"ABCD1234","origin":"https://litgui.com"}');
    assert.equal(stale.status, 409, stale.body);
    assert.equal(JSON.parse(stale.body).state, "stale");
    assert.deepEqual(pairDirEntries(), []);
    const ok = await pairCode('{"code":"ABCD1234","origin":"https://preview.example"}');
    assert.equal(ok.status, 200, ok.body);
    assert.equal(droppedText(), "origin https://preview.example\nABCD1234");
  } finally {
    fs.rmSync(path.join(pairDir, "code"), { force: true });
    setStatus(null);
  }
});

test("pair: a code still waiting for the service is not replaced -> 409 queued; once taken, the next is accepted", async () => {
  setStatus("idle");
  const code = path.join(pairDir, "code");
  try {
    assert.equal((await pairCode('{"code":"FIRST111"}')).status, 200);
    const second = await pairCode('{"code":"SECOND22"}');
    assert.equal(second.status, 409, second.body);
    assert.equal(JSON.parse(second.body).state, "queued");
    assert.equal(droppedText(), "origin https://preview.example\nFIRST111");
    fs.rmSync(code); // the service took it
    assert.equal((await pairCode('{"code":"SECOND22"}')).status, 200);
    assert.equal(droppedText(), "origin https://preview.example\nSECOND22");
  } finally {
    fs.rmSync(code, { force: true });
    setStatus(null);
  }
});

test("pair: a drop that can't be created -> 500; the log names the error code, never the pairing code", async () => {
  setStatus("idle");
  const { pairDir: dir, logger } = controller;
  const lines = [];
  controller.pairDir = path.join(scratch, "no-such-dir");
  controller.logger = { ...logger, warn: (m) => lines.push(m) };
  try {
    const r = await pairCode('{"code":"SECRET99"}');
    assert.equal(r.status, 500, r.body);
    assert.deepEqual(lines, ["[LitGUI] Could not write pairing code (ENOENT)"]);
  } finally {
    Object.assign(controller, { pairDir: dir, logger });
    setStatus(null);
  }
});

test("pair: a code that is not encrypted is refused, whatever else is right", async () => {
  setStatus("idle");
  try {
    for (const body of ['{"code":"ABCD1234"}', '{"sealed":"ABCD1234"}', '{"sealed":{}}', "{}"]) {
      const r = await pair("localhost", "application/json", body);
      assert.equal(r.status, 400, r.body);
    }
    assert.deepEqual(pairDirEntries(), []);
  } finally {
    setStatus(null);
  }
});

test("pair: what travels over the network doesn't show the code and is no use to another player", async () => {
  setStatus("idle");
  const noop = () => {};
  const other = new Controller_({ coreCommand: {}, logger: { info: noop, warn: noop, error: noop }, configManager: {} });
  const otherDir = path.join(scratch, "other-pair");
  fs.mkdirSync(otherDir);
  Object.assign(other, { statusFile, apiBaseFile, pairDir: otherDir, port: await freePort(), linkWindow: controller.linkWindow });
  other._startExpress();
  while (!other.pairKey || !other.expressServer.listening) await new Promise((r) => setTimeout(r, 20));
  const captured = sealed('{"code":"SECRET99"}');
  assert.ok(!captured.includes("SECRET99") && !Buffer.from(JSON.parse(captured).sealed, "base64").toString("latin1").includes("SECRET99"));
  assert.notEqual(captured, sealed('{"code":"SECRET99"}'), "the same code never looks the same twice");
  const mine = port;
  try {
    port = other.port;
    const r = await pair("localhost", "application/json", captured);
    assert.equal(r.status, 400, r.body);
    assert.deepEqual(fs.readdirSync(otherDir), []);
    port = mine;
    assert.equal((await pair("localhost", "application/json", captured)).status, 200);
    assert.equal(droppedText(), "origin https://preview.example\nSECRET99");
  } finally {
    port = mine;
    await new Promise((resolve) => other.expressServer.close(resolve));
    fs.rmSync(path.join(pairDir, "code"), { force: true });
    setStatus(null);
  }
});

test("pair: a linked player takes no code, whatever its tunnel does; the switch doesn't open either", async () => {
  try {
    for (const state of ["error", "idle"]) {
      fs.writeFileSync(statusFile, JSON.stringify({ state, detail: "tunnel process exited", origin: "https://preview.example", claimed: true }));
      controller.linkWindow.open();
      const r = await pair("localhost");
      assert.equal(r.status, 409, r.body);
      assert.deepEqual(pairDirEntries(), []);
      assert.equal(JSON.parse((await request({ urlPath: "/api/cloud", host: "localhost" })).body).linkOpen, false);
      assert.equal(controller.linkWindow.secondsLeft({ state: "idle" }), 0, "a link closes it");
    }
  } finally {
    controller.linkWindow.open();
    setStatus(null);
  }
});

test("pair: a code is decrypted only when it could be taken, one at a time and ten a minute", async () => {
  const { open } = controller.pairKey;
  const body = sealed('{"code":"ABCD1234"}');
  const post = (b = body) => request({ method: "POST", urlPath: "/api/pair", host: "localhost", contentType: "application/json", body: b });
  let opened = 0;
  let finish = [];
  controller.pairKey.open = () => { opened++; return new Promise((r) => finish.push(r)); };
  try {
    for (const state of ["running", "claiming", null]) {
      setStatus(state);
      assert.equal((await post()).status, 409);
    }
    setStatus("idle");
    controller.linkWindow.close();
    assert.equal(JSON.parse((await post()).body).state, "closed");
    controller.linkWindow.open();
    assert.equal((await post('{"sealed":"AAAA"}')).status, 400);
    assert.equal(opened, 0);

    controller.pairOpened = [];
    const first = post();
    while (!opened) await new Promise((r) => setTimeout(r, 5));
    assert.equal(JSON.parse((await post()).body).state, "busy");
    controller.linkWindow.close(); // switched off meanwhile
    finish.pop()("ABCD1234");
    assert.equal(JSON.parse((await first).body).state, "closed");
    assert.deepEqual(pairDirEntries(), []);
    controller.linkWindow.open();

    controller.pairKey.open = async () => { opened++; return null; };
    for (let i = 1; i < 10; i++) assert.equal((await post()).status, 400);
    assert.equal(JSON.parse((await post()).body).state, "busy");
    assert.equal(opened, 10);
  } finally {
    controller.pairKey.open = open;
    controller.pairOpened = [];
    controller.linkWindow.open();
    setStatus(null);
  }
});

test("pair: only while linking is open -> 409 closed otherwise; the page is told", async () => {
  setStatus("idle");
  try {
    controller.linkWindow.close();
    const r = await pair("localhost");
    assert.equal(r.status, 409, r.body);
    assert.equal(JSON.parse(r.body).state, "closed");
    assert.deepEqual(pairDirEntries(), []);
    let s = JSON.parse((await request({ urlPath: "/api/cloud", host: "localhost" })).body);
    assert.equal(s.linkOpen, false);
    controller.linkWindow.open();
    s = JSON.parse((await request({ urlPath: "/api/cloud", host: "localhost" })).body);
    assert.equal(s.linkOpen, true);
    assert.equal(s.pairKey, controller.pairKey.modulus);
  } finally {
    controller.linkWindow.open();
    setStatus(null);
  }
});

test("the switch on Volumio's settings page: on for 10 minutes, off again, none on a linked player", async () => {
  const toasts = [];
  const pushed = [];
  const saved = controller.commandRouter;
  controller.commandRouter = {
    ...saved,
    broadcastToastMessage: (...a) => toasts.push(a[2]),
    broadcastMessage: (m, c) => pushed.push([m, c]),
    getUIConfigOnPlugin: () => controller.getUIConfig(),
    i18nJson: () => createRequire(path.join(scratch, "index.js"))("kew").resolve(JSON.parse(fs.readFileSync(path.join(scratch, "UIConfig.json"), "utf8"))),
  };
  const section = async () => (await controller.getUIConfig()).sections[1];
  setStatus("idle");
  try {
    controller.linkWindow.close();
    let [button] = (await section()).content;
    assert.equal(button.label, "Allow linking for 10 minutes");
    assert.deepEqual(button.onClick, { type: "plugin", endpoint: "user_interface/litgui", method: "setLinking", data: { open: true } });
    const on = button.onClick.data;
    await controller.setLinking(on);
    assert.ok(controller.linkWindow.secondsLeft({ state: "idle" }) > 590);
    assert.equal(pushed[0][0], "pushUiConfig");
    [button] = pushed[0][1].sections[1].content;
    assert.equal(button.label, "Stop allowing linking");
    assert.equal(button.description, "Linking is allowed for 10 more minutes.");
    await controller.setLinking(button.onClick.data);
    assert.equal(controller.linkWindow.secondsLeft({ state: "idle" }), 0);
    assert.deepEqual(toasts, ["Linking to LitGUI Cloud is open for 10 minutes.", "Linking is off."]);
    controller.commandRouter.broadcastToastMessage = () => { throw new Error("no toasts"); };
    await controller.setLinking(on);
    assert.ok(controller.linkWindow.secondsLeft({ state: "idle" }) > 590, "on, message or not");
    controller.commandRouter.broadcastToastMessage = (...a) => toasts.push(a[2]);
    toasts.length = 0;
    await controller.setLinking(on);
    assert.ok(controller.linkWindow.secondsLeft({ state: "idle" }) > 590, "tapped twice: still on");
    for (let i = 0; i < 2; i++) await controller.setLinking({ open: false });
    assert.equal(controller.linkWindow.secondsLeft({ state: "idle" }), 0, "tapped twice: still off");
    for (const nothing of [undefined, [], {}, { open: "true" }]) await controller.setLinking(nothing);
    assert.equal(controller.linkWindow.secondsLeft({ state: "idle" }), 0);
    setStatus("running");
    toasts.length = 0;
    await controller.setLinking(on); // a page from before the link
    assert.deepEqual(toasts, []);
    assert.equal(controller.linkWindow.secondsLeft({ state: "idle" }), 0);
    const linked = await section();
    assert.deepEqual(linked.content, []);
    assert.match(linked.description, /This player is linked/);
    fs.writeFileSync(statusFile, JSON.stringify({ state: "unsupported", detail: "needs Volumio 4" }));
    const older = await section();
    assert.deepEqual([older.content, older.description], [[], "Remote access needs Volumio 4."]);
    setStatus("unsupported"); // the processor
    assert.match((await section()).description, /isn't waiting for a code/);
  } finally {
    controller.commandRouter = saved;
    controller.linkWindow.open();
    setStatus(null);
  }
});

test("every open Volumio page is told once when a code has linked the player, and only then", async () => {
  const toasts = [];
  const saved = controller.commandRouter;
  const pollMs = controller.linkPollMs;
  const ticks = () => new Promise((r) => setTimeout(r, 150));
  controller.commandRouter = { ...saved, broadcastToastMessage: (...a) => toasts.push(a) };
  controller.linkPollMs = 10;
  try {
    setStatus("running"); // linked already, as after a restart
    await ticks();
    assert.deepEqual(toasts, []);
    for (const broken of [false, true]) {
      setStatus("idle");
      if (broken) controller.commandRouter.broadcastToastMessage = () => { throw new Error("no toasts"); };
      controller.linkWindow.open();
      assert.equal((await pairCode('{"code":"ABCD1234"}')).status, 200);
      fs.rmSync(path.join(pairDir, "code"));
      setStatus("claiming");
      await ticks();
      assert.equal(toasts.length, broken ? 1 : 0);
      setStatus("waiting-tunnel");
      await ticks();
      setStatus("running");
      await ticks();
      assert.deepEqual(toasts, [["success", "LitGUI", "This player is now linked to a LitGUI account."]]);
    }
    assert.equal((await request({ urlPath: "/api/cloud", host: "localhost" })).status, 200);
  } finally {
    controller.commandRouter = saved;
    controller.linkPollMs = pollMs;
    controller.linkWindow.open();
    setStatus(null);
  }
});

// ---- link-window.js ----
const HOUR = 3600;
function windowAt(file = null) {
  const clock = { up: 1000, pass: (s) => { clock.up += s; } };
  const openFile = path.join(scratch, "link-open");
  const bootIdFile = path.join(scratch, "boot-id");
  fs.writeFileSync(bootIdFile, "11111111-2222-3333-4444-555555555555\n");
  if (file === null) fs.rmSync(openFile, { force: true });
  else fs.writeFileSync(openFile, file);
  const offFile = path.join(scratch, "linking-off-unit");
  fs.rmSync(offFile, { force: true });
  const start = () => new LinkWindow({ openFile, bootIdFile, offFile, uptime: () => clock.up });
  return [start(), clock, bootIdFile, openFile, start];
}
const idle = { state: "idle", detail: "waiting for pairing code" };
const BOOT = "11111111-2222-3333-4444-555555555555";

test("linking: closed by default; the installer's hour ends by itself and never outlives the boot", () => {
  assert.equal(windowAt()[0].secondsLeft(idle), 0);
  const [w, clock, bootIdFile] = windowAt(`${BOOT} ${1000 + HOUR}\n`);
  assert.equal(w.secondsLeft(idle), HOUR);
  clock.pass(HOUR - 1);
  assert.equal(w.secondsLeft({ state: "error", detail: "claim failed HTTP 400" }), 1);
  clock.pass(1);
  assert.equal(w.secondsLeft(idle), 0);
  clock.up = 10; // rebooted: uptime starts again, the boot id differs
  fs.writeFileSync(bootIdFile, "99999999-2222-3333-4444-555555555555\n");
  assert.equal(w.secondsLeft(idle), 0);
  for (const bad of ["", "x", `${BOOT} 99999999999999\n`, `${BOOT} -5\n`, `${BOOT} 5000`]) assert.equal(windowAt(bad)[0].secondsLeft(idle), 0, bad);
});

test("linking: switched off by hand stays off over a restart and an update, until the player was linked", async () => {
  let [w, clock, , openFile, start] = windowAt(`${BOOT} ${1000 + HOUR}\n`);
  w.close();
  assert.equal(w.secondsLeft(idle), 0);
  w = start();
  assert.equal(w.secondsLeft(idle), 0, "Volumio restarted");
  fs.writeFileSync(openFile, `${BOOT} ${clock.up + HOUR}\n`);
  w = start();
  assert.equal(w.secondsLeft(idle), 0, "updated");
  w.open();
  assert.equal(w.secondsLeft(idle), 600, "the switch still works");
  clock.pass(600);
  assert.equal(w.secondsLeft(idle), 0, "and goes back to off");
  assert.equal(w.secondsLeft({ state: "waiting-tunnel" }), 0);
  const unlinked = { state: "idle", unlinked: `${BOOT} ${clock.up}` };
  assert.equal(w.secondsLeft(unlinked), HOUR);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(start().secondsLeft(unlinked), HOUR);
});

test("linking: the switch is 10 minutes and ends with a link; the installer opens it again", () => {
  const [w, clock, , openFile] = windowAt();
  w.open();
  assert.equal(w.secondsLeft(idle), 600);
  clock.pass(600);
  assert.equal(w.secondsLeft(idle), 0);
  w.open();
  w.secondsLeft({ state: "waiting-tunnel" });
  assert.equal(w.secondsLeft(idle), 0);
  fs.writeFileSync(openFile, `${BOOT} ${clock.up + HOUR}\n`); // the installer ran again
  assert.equal(w.secondsLeft(idle), HOUR);
});

test("linking: an hour after a confirmed removal, by uptime and within that boot", () => {
  const [w, clock, bootIdFile, , start] = windowAt();
  const unlinked = { state: "idle", detail: "access revoked -- enter a new pairing code", unlinked: `${BOOT} ${clock.up}` };
  clock.pass(60);
  assert.equal(w.secondsLeft(unlinked), HOUR - 60);
  assert.equal(w.secondsLeft({ ...unlinked, state: "error", detail: "claim failed HTTP 400" }), HOUR - 60, "a refused code");
  assert.equal(start().secondsLeft(unlinked), HOUR - 60, "Volumio restarted");
  clock.pass(HOUR);
  assert.equal(w.secondsLeft(unlinked), 0);
  assert.equal(w.secondsLeft({ ...unlinked, writtenAt: Date.now() }), 0, "whatever the clock and the file's time say");
  for (const bad of ["", 5, null, `${BOOT} ${clock.up + 1}`, `${BOOT} x`]) assert.equal(w.secondsLeft({ ...unlinked, unlinked: bad }), 0, String(bad));
  const again = { ...unlinked, unlinked: `${BOOT} ${clock.up}` };
  assert.equal(w.secondsLeft(again), HOUR);
  fs.writeFileSync(bootIdFile, "99999999-2222-3333-4444-555555555555\n");
  assert.equal(w.secondsLeft(again), 0, "rebooted");
  fs.writeFileSync(bootIdFile, `${BOOT}\n`);
  w.close();
  assert.equal(w.secondsLeft(again), 0, "switched off");
});

test("every reply refuses to be framed: page, bundle, deep link, API, refusals", async () => {
  for (const [urlPath, host, status] of [
    ["/", "localhost", 200], ["/litgui-panel.js", "localhost", 200], ["/playback", "volumio.lan:7777", 200],
    ["/api/cloud", "localhost", 200], ["/api/cloud", "evil.example", 403],
  ]) {
    const r = await request({ urlPath, host });
    assert.equal(r.status, status, urlPath);
    assert.equal(r.headers["content-security-policy"], "frame-ancestors 'none'", urlPath);
    assert.equal(r.headers["x-frame-options"], "DENY", urlPath);
  }
});

for (const state of ["unsupported", "starting", "claiming", "running", "revoked", "waiting-tunnel", "server_mismatch", "lapsed"]) {
  test(`pair: service state "${state}" -> 409, nothing written`, async () => {
    setStatus(state);
    try {
      const r = await pair("localhost");
      assert.equal(r.status, 409, r.body);
      assert.equal(JSON.parse(r.body).state, state);
      assert.deepEqual(pairDirEntries(), []);
    } finally {
      setStatus(null);
    }
  });
}

test("cloud: returns the fixture status", async () => {
  setStatus("unsupported");
  try {
    const r = await request({ urlPath: "/api/cloud", host: "localhost" });
    assert.equal(JSON.parse(r.body).state, "unsupported");
  } finally {
    setStatus(null);
  }
});

// T59 PC-8: the dashboard link's origin (`apiBase`) is root's api-base,
// never anything the service-writable status file says.
const getCloud = async () => JSON.parse((await request({ urlPath: "/api/cloud", host: "localhost" })).body);
test("cloud (T59): apiBase = root's api-base; a tampered status origin/apiBase does not change it", async () => {
  fs.writeFileSync(statusFile, JSON.stringify({ state: "lapsed", detail: "subscription_required", deviceId: "d", name: "", origin: "https://evil.example", apiBase: "https://evil.example" }));
  try {
    const s = await getCloud();
    assert.equal(s.apiBase, "https://preview.example");
    assert.equal(s.state, "lapsed");
    assert.equal(s.origin, "https://evil.example", "the service's own origin still passes through (pairing checks it against api-base)");
  } finally {
    setStatus(null);
  }
});

for (const [label, content] of [["missing", null], ["not https", "http://preview.example\n"], ["with a path", "https://preview.example/x\n"]]) {
  test(`cloud (T59): api-base ${label} -> apiBase null even if the status names one`, async () => {
    fs.writeFileSync(statusFile, JSON.stringify({ state: "running", detail: "", deviceId: "d", name: "Den", origin: "https://preview.example", apiBase: "https://preview.example" }));
    if (content === null) fs.rmSync(apiBaseFile, { force: true });
    else fs.writeFileSync(apiBaseFile, content);
    try {
      const s = await getCloud();
      assert.equal(s.apiBase, null);
      assert.equal(s.state, "running");
    } finally {
      fs.writeFileSync(apiBaseFile, "https://preview.example \nignored\n");
      setStatus(null);
    }
  });
}

for (const [label, raw] of [["absent", null], ["not JSON", "{oops"], ["JSON null", "null"], ["a JSON array", '["https://evil.example"]'], ["a JSON string", '"https://evil.example"']]) {
  test(`cloud (T59): status file ${label} -> unavailable, no apiBase`, async () => {
    if (raw === null) fs.rmSync(statusFile, { force: true });
    else fs.writeFileSync(statusFile, raw);
    try {
      const s = await getCloud();
      assert.deepEqual(s, { state: "unavailable", detail: "cloud service not running", deviceId: "" });
    } finally {
      setStatus(null);
    }
  });
}

const UNAVAILABLE = { state: "unavailable", detail: "cloud service not running", deviceId: "" };
test("cloud: only the documented status fields, each of its own type", async () => {
  controller.linkWindow.open();
  const good = { state: "error", detail: "claim failed HTTP 400", deviceId: "d", name: "Den", origin: "https://preview.example", claimed: false };
  try {
    fs.writeFileSync(statusFile, JSON.stringify({ ...good, unlinked: "b 1", token: "SECRET", linkOpen: "yes", pairKey: "x", __proto__x: 1, extra: { a: 1 } }));
    assert.deepEqual(await getCloud(), { ...good, apiBase: "https://preview.example", linkOpen: true, pairKey: controller.pairKey.modulus, ai: false });
    fs.writeFileSync(statusFile, JSON.stringify({ state: "idle", detail: { a: 1 }, deviceId: 5, name: ["x"], origin: null, claimed: "true" }));
    assert.deepEqual(await getCloud(), { state: "idle", apiBase: "https://preview.example", linkOpen: true, pairKey: controller.pairKey.modulus, ai: false });
    fs.writeFileSync(statusFile, JSON.stringify({ ...good, name: "x".repeat(5000) }));
    assert.equal((await getCloud()).name, undefined);
    for (const state of [undefined, 5, {}, "x".repeat(5000)]) {
      fs.writeFileSync(statusFile, JSON.stringify({ ...good, state }));
      assert.deepEqual(await getCloud(), UNAVAILABLE);
    }
  } finally {
    setStatus(null);
  }
});

test("a player that can't be linked: pair and cloud say so, also without a key (Volumio 3)", async () => {
  const { pairKey } = controller;
  controller.pairKey = null;
  controller.linkWindow.open();
  try {
    fs.writeFileSync(statusFile, JSON.stringify({ state: "unsupported", detail: "needs Volumio 4", origin: "" }));
    assert.equal(JSON.parse((await pair("localhost", "application/json", '{"sealed":"x"}')).body).state, "unsupported");
    const s = await getCloud();
    assert.deepEqual([s.state, s.detail, s.linkOpen, s.pairKey], ["unsupported", "needs Volumio 4", false, null]);
    setStatus("idle"); // the key isn't made yet
    assert.equal(JSON.parse((await pair("localhost", "application/json", '{"sealed":"x"}')).body).state, "starting");
    assert.equal((await getCloud()).linkOpen, true);
  } finally {
    controller.pairKey = pairKey;
    setStatus(null);
  }
});

test("cloud: a status file over 64 KB is not read", async () => {
  const { readFileSync, readSync } = fs;
  let most = 0;
  fs.readSync = (...a) => { const n = readSync(...a); most = Math.max(most, n); return n; };
  try {
    fs.writeFileSync(statusFile, JSON.stringify({ state: "idle", detail: "" }).padEnd(65536));
    assert.equal((await getCloud()).state, "idle");
    fs.writeFileSync(statusFile, JSON.stringify({ state: "idle", detail: "" }).padEnd(5_000_000));
    assert.deepEqual(await getCloud(), UNAVAILABLE);
    assert.ok(most <= 65537, String(most));
  } finally {
    Object.assign(fs, { readFileSync, readSync });
    setStatus(null);
  }
});

test("cloud: a status that is a link, a pipe or anything but a file is refused without waiting", async (t) => {
  const elsewhere = path.join(scratch, "elsewhere.json");
  fs.writeFileSync(elsewhere, JSON.stringify({ state: "running", detail: "" }));
  const { openSync, fstatSync } = fs;
  const LINUX = process.platform !== "win32";
  if (!LINUX) Object.assign(fs.constants, { O_NOFOLLOW: 0x20000, O_NONBLOCK: 0x800 }); // Node on Windows has neither
  try {
    // On every system: how the file is opened, and that its type is checked on the open file.
    setStatus("running");
    const flags = [];
    fs.openSync = (f, how, ...rest) => { if (f === statusFile) flags.push(how); return openSync(f, LINUX ? how : "r", ...rest); };
    assert.equal((await getCloud()).state, "running");
    assert.deepEqual(flags, [fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK]);
    fs.fstatSync = (fd) => Object.assign(fstatSync(fd), { isFile: () => false });
    assert.deepEqual(await getCloud(), UNAVAILABLE);
    Object.assign(fs, { openSync, fstatSync });
    if (!LINUX) return t.diagnostic("links and pipes themselves: only on Linux");
    fs.rmSync(statusFile);
    fs.symlinkSync(elsewhere, statusFile);
    assert.deepEqual(await getCloud(), UNAVAILABLE);
    fs.rmSync(statusFile);
    execFileSync("mkfifo", [statusFile]);
    assert.deepEqual(await getCloud(), UNAVAILABLE);
  } finally {
    Object.assign(fs, { openSync, fstatSync });
    if (!LINUX) { delete fs.constants.O_NOFOLLOW; delete fs.constants.O_NONBLOCK; }
    setStatus(null);
  }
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

// ---- T70-T round 5: /api/tap (LAN) and the pluginEndpoint method (cloud) ----
test("tap: disallowed Host -> 403, nothing runs", async () => {
  const r = await tap("evil.example", { id: tapId(), cmd: "pause" });
  assert.equal(r.status, 403, r.body);
  assert.deepEqual(volumioCalls, []);
});

test("tap: text/plain and form bodies -> 415, nothing runs", async () => {
  for (const ct of ["text/plain", "application/x-www-form-urlencoded"]) {
    const r = await tap("localhost", JSON.stringify({ id: tapId(), cmd: "pause" }), ct);
    assert.equal(r.status, 415, r.body);
  }
  assert.deepEqual(volumioCalls, []);
});

test("tap: bad command -> 400 bad_command, nothing runs", async () => {
  const r = await tap("localhost", { id: tapId(), cmd: "stop" });
  assert.equal(r.status, 400, r.body);
  assert.deepEqual(JSON.parse(r.body), { error: "bad_command" });
  assert.deepEqual(volumioCalls, []);
});

test("tap: allowed Host + JSON -> 200 { id, outcome, state }; a repeated id runs once", async () => {
  const id = tapId();
  const r = await tap("192.168.0.26:7777", { id, cmd: "pause" });
  assert.equal(r.status, 200, r.body);
  const b = JSON.parse(r.body);
  assert.equal(b.id, id);
  assert.equal(b.outcome, "ok");
  assert.equal(b.state.uri, "track-1");
  const again = await tap("192.168.0.26:7777", { id, cmd: "pause" });
  assert.deepEqual(JSON.parse(again.body), b);
  assert.deepEqual(volumioCalls, ["pause"]);
  volumioCalls.length = 0;
});

test("tap: pluginEndpoint method resolves the answer; a bad tap rejects bad_command", async () => {
  const id = tapId();
  const b = await controller.tapEndpoint({ id, cmd: "seek", args: { value: 10 }, at: { uri: "track-1", position: 0 } });
  assert.equal(b.outcome, "ok");
  await assert.rejects(controller.tapEndpoint({ id: tapId(), cmd: "seek", args: { value: 10 } }), (e) => e === "bad_command");
  assert.deepEqual(volumioCalls, ["seek(10)"]);
  volumioCalls.length = 0;
});

test("tap + T73: onStart registers the litgui-tap and litgui-ai pluginEndpoints; onStop removes both", async () => {
  const added = [];
  const removed = [];
  const noop = () => {};
  const c = new Controller_({
    coreCommand: { registerThirdPartyUI: noop, addPluginRestEndpoint: (d) => added.push(d), removePluginRestEndpoint: (d) => removed.push(d), ...fakeVolumio },
    logger: { info: noop, warn: noop, error: noop },
    configManager: {},
  });
  c.port = await freePort();
  // T73: the AI state and token paths point at fixtures (never the real /data or /run paths)
  c.ai.dataDir = path.join(scratch, "fixture-ai-data");
  c.ai.tokenFile = path.join(scratch, "fixture-ai-token");
  await c.onStart();
  await c.onStop();
  assert.deepEqual(added, [
    { endpoint: "litgui-tap", type: "user_interface", name: "litgui", method: "tapEndpoint" },
    { endpoint: "litgui-ai", type: "user_interface", name: "litgui", method: "aiEndpoint" },
  ]);
  assert.deepEqual(removed, [{ endpoint: "litgui-tap" }, { endpoint: "litgui-ai" }]);
  assert.ok(fs.existsSync(path.join(scratch, "fixture-ai-data", "ai-history.json")), "AI state created in the fixture dir");
  // T73: a LAN caller without a MAC is refused, and nothing answers but "not ready" without a token file
  await assert.rejects(c.aiEndpoint({ op: "status" }), (e) => e === "ai_not_ready");
  await assert.rejects(c.aiEndpoint("op=status"), (e) => e === "unauthorized");
});

test("tap (r6): a body over 4 KiB -> 413, nothing runs", async () => {
  const body = JSON.stringify({ id: tapId(), cmd: "pause", pad: "x".repeat(4200) });
  const r = await tap("localhost", body);
  assert.equal(r.status, 413, r.body.slice(0, 80));
  assert.deepEqual(volumioCalls, []);
});

test("tap (r7): Previous on a service without seek -> waits for the track change, not an instant restart ok", async () => {
  vm.uri = "track-5";
  vm.service = {}; // no seek()
  const r = await tap("localhost", { id: tapId(), cmd: "prev" });
  const b = JSON.parse(r.body);
  assert.equal(b.outcome, "ok");
  assert.equal(b.state.uri, "track-4", "answered only once Volumio went back a track");
  assert.equal(fakeVolumio.stateMachine.previousTrackonPrev, false);
  volumioCalls.length = 0;
  vm.uri = "track-1";
});

test("tap (r7): Previous with seek: Volumio arms its latch -> instant restart ok; a second Previous within 3 s goes back", async () => {
  vm.uri = "track-5";
  vm.service = { seek() {} };
  await tapsIdle();
  const t0 = Date.now();
  const r1 = JSON.parse((await tap("localhost", { id: tapId(), cmd: "prev" })).body);
  assert.equal(r1.outcome, "ok");
  assert.equal(r1.state.uri, "track-5");
  assert.ok(Date.now() - t0 < 300, `restart answered after ${Date.now() - t0} ms`);
  const r2 = JSON.parse((await tap("localhost", { id: tapId(), cmd: "prev" })).body);
  assert.equal(r2.outcome, "ok");
  assert.equal(r2.state.uri, "track-4");
  volumioCalls.length = 0;
  vm.uri = "track-1";
});

test("tap (r8): the latch is read inside the synchronous previous() call: another Previous arming it while the call's promise is pending is not taken as a restart", async () => {
  vm.uri = "track-5";
  vm.service = {}; // no seek(): this Previous goes back a track
  fakeVolumio.stateMachine.previousTrackonPrev = false; // (the previous case left it armed)
  vm.prevResult = () => new Promise((ok) => setTimeout(() => {
    fakeVolumio.stateMachine.previousTrackonPrev = true; // another client's Previous, while ours is pending
    ok();
  }, 100));
  try {
    const b = JSON.parse((await tap("localhost", { id: tapId(), cmd: "prev" })).body);
    assert.equal(b.outcome, "ok");
    assert.equal(b.state.uri, "track-4", "answered on the track change, not as a restart");
  } finally {
    vm.prevResult = null;
    fakeVolumio.stateMachine.previousTrackonPrev = false;
    volumioCalls.length = 0;
    vm.uri = "track-1";
  }
});

test("AI: a queued local track has its title in `name` (title null, as the mpd plugin queues it) -> the AI's queue read uses it", () => {
  const sm = fakeVolumio.stateMachine;
  const uri = "mnt/NAS/NAS/Music/Korn - Korn (Qobuz)/Korn - Clown (Album Version).flac";
  sm.playQueue = { arrayQueue: [{ uri, service: "mpd", title: null, name: "Clown (Album Version)", artist: "Korn", album: "Korn" }] };
  try {
    assert.deepEqual(controller._aiVolumio().readState().queue, [{ uri, service: "mpd", title: "Clown (Album Version)", artist: "Korn", album: "Korn" }]);
  } finally {
    delete sm.playQueue;
  }
});

test("AI that can't be loaded or started, or breaks later, leaves the page, pairing and taps working; AI is off", async () => {
  const file = path.join(scratch, "ai-radio.js"), whole = fs.readFileSync(file, "utf8"), index = path.join(scratch, "index.js");
  const load = createRequire(index), noop = () => {};
  for (const broken of [null, "throw new Error('x');", "syntax error (", "module.exports = {};", "module.exports = { AiRadio: function () { throw new Error('x'); } };",
    "module.exports = { AiRadio: function () { this.start = this.stop = this.isReady = this.handle = function () { throw new Error('x'); }; } };"]) {
    if (broken === null) fs.rmSync(file); else fs.writeFileSync(file, broken);
    for (const f of [file, index]) delete load.cache[f];
    const warned = [];
    let c;
    try {
      const Fresh = load(index);
      const logger = { info: noop, warn: (m) => warned.push(m), error: noop };
      c = new Fresh({ coreCommand: { registerThirdPartyUI: noop, addPluginRestEndpoint: noop, sharedVars: { get: () => "en" }, ...fakeVolumio }, logger, configManager: {} });
      Object.assign(c, { port: await freePort(), statusFile, pairDir, apiBaseFile, linkWindow: controller.linkWindow });
      await c.onStart();
      while (!c.pairKey || !c.expressServer.listening) await new Promise((r) => setTimeout(r, 20));
      const at = (urlPath, method = "GET", body = "") => new Promise((resolve, reject) => {
        const q = http.request({ host: "127.0.0.1", port: c.port, path: urlPath, method, headers: { "Content-Type": "application/json", Host: "localhost" } }, (r) => {
          let b = "";
          r.on("data", (d) => { b += d; }).on("end", () => resolve({ status: r.statusCode, body: b }));
        });
        q.on("error", reject).end(body);
      });
      fs.writeFileSync(statusFile, JSON.stringify({ state: "idle" }));
      assert.equal((await at("/")).status, 200, String(broken));
      const cloud = JSON.parse((await at("/api/cloud")).body);
      assert.deepEqual([cloud.state, cloud.ai, cloud.pairKey], ["idle", false, c.pairKey.modulus]);
      assert.equal(JSON.parse((await at("/api/tap", "POST", "{}")).body).error, "bad_command");
      await assert.rejects(c.tapEndpoint({}), (e) => e === "bad_command");
      await assert.rejects(c.aiEndpoint({ op: "status" }), (e) => ["ai_not_ready", "device_error"].includes(e));
    } finally {
      await c?.onStop();
      fs.writeFileSync(file, whole);
    }
    assert.ok(warned.some((m) => m.includes("AI")), String(broken));
  }
  for (const f of [file, index]) delete load.cache[f];
});

test("AI: with a service switched off, only the others' own searches run; with none off, Volumio's search as before", async () => {
  const saved = controller.commandRouter;
  const asked = [];
  controller.commandRouter = { ...saved, musicLibrary: { searchOnPlugin: async (type, name, query) => { asked.push([type, name, query.value]); if (name === "tidal") throw new Error("signed out"); return name === "qobuz" ? null : [{ items: [name] }]; } } };
  try {
    const found = await controller._aiVolumio().search("a b", ["mpd", "qobuz", "tidal"]);
    assert.deepEqual(asked, [["music_service", "mpd", "a b"], ["music_service", "qobuz", "a b"], ["music_service", "tidal", "a b"]]);
    assert.deepEqual(found, { navigation: { lists: [{ items: ["mpd"] }] } });
  } finally {
    controller.commandRouter = saved;
  }
});

test("tap (r9): Previous at queue position 0 while stopped: index.js reads Volumio's branch (stateMachine fields) -> unchanged at once", async () => {
  const sm = fakeVolumio.stateMachine;
  const saved = { ...sm };
  const savedPrev = fakeVolumio.volumioPrevious;
  Object.assign(sm, { currentStatus: "stop", currentPosition: 0, playQueue: { arrayQueue: [{}, {}, {}] }, currentRandom: false, currentRepeat: false, currentConsume: false, isVolatile: false, isUpnp: false, isConsume: false });
  fakeVolumio.volumioPrevious = () => { volumioCalls.push("prev"); }; // stock: stopped at 0 -> nothing
  try {
    await tapsIdle();
    const t0 = Date.now();
    const b = JSON.parse((await tap("localhost", { id: tapId(), cmd: "prev" })).body);
    assert.equal(b.outcome, "unchanged");
    assert.ok(Date.now() - t0 < 300, `answered after ${Date.now() - t0} ms`);
    assert.deepEqual(volumioCalls, ["prev"]);
  } finally {
    for (const k of Object.keys(sm)) delete sm[k];
    Object.assign(sm, saved);
    fakeVolumio.volumioPrevious = savedPrev;
    volumioCalls.length = 0;
  }
});
