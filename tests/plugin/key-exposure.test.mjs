// Volumio's web server runs as the same user as the plugin and hands files to any LAN caller. These
// tests serve a scratch tree through the same routes (the real express.static at the player's
// versions, plus albumart.js's own file reader) and check that neither the AI keys the tunnel wrapper
// publishes nor a queued pairing code comes back, whatever name or path is asked for, while the
// plugin and the wrapper still read them. Every check also runs against the 8c5a8e8 code, which leaked
// both: that shows the routes and the search work.
//
//   npm ci --prefix tests/plugin/volumio-http
//   node --test tests/plugin/key-exposure.test.mjs
//
// The 8c5a8e8 files come from git; LITGUI_OLD_PLUGIN=<dir> points at a copy instead.
import "./posix-links.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { bash } from "./posix-links.mjs";
import { makeEnv } from "./ai-harness.mjs";
import { sealCode } from "../../frontend/src/utils/seal-code.js"; // npm ci --prefix frontend

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..", "..");
const DEPS = path.join(here, "volumio-http");
if (!fs.existsSync(path.join(DEPS, "node_modules", "express"))) throw new Error("run: npm ci --prefix tests/plugin/volumio-http");
const depsRequire = createRequire(path.join(DEPS, "package.json"));
const express = depsRequire("express");
const OLD_REV = "8c5a8e8";
const FILES = ["index.js", "tap-command.js", "ai-radio.js", "litgui-tunnel-wrapper.sh"];
const NEW_FILES = ["link-window.js"]; // not in OLD_REV
const slash = (p) => p.replaceAll("\\", "/");

let scratch; // under DEPS, so the plugin copies find express and kew
const src = {}; // {now, old}: a dir with that revision's plugin files

before(() => {
  scratch = fs.mkdtempSync(path.join(DEPS, "scratch-"));
  for (const rev of ["now", "old"]) {
    src[rev] = path.join(scratch, rev);
    fs.mkdirSync(path.join(src[rev], "ui"), { recursive: true });
    for (const f of rev === "now" ? [...FILES, ...NEW_FILES] : FILES) {
      const text = rev === "now" ? fs.readFileSync(path.join(repo, "plugin", f))
        : process.env.LITGUI_OLD_PLUGIN ? fs.readFileSync(path.join(process.env.LITGUI_OLD_PLUGIN, f))
        : execFileSync("git", ["-C", repo, "show", `${OLD_REV}:plugin/${f}`], { maxBuffer: 1 << 26 });
      fs.writeFileSync(path.join(src[rev], f), text);
    }
  }
});
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

test("the web server under test is the player's", () => {
  const version = (m) => depsRequire(`${m}/package.json`).version;
  assert.deepEqual([version("express"), version("serve-static"), version("send")], ["4.19.2", "1.15.0", "0.18.0"]);
});

// ── the player's routes ───────────────────────────────────────────────────────

/** A scratch "/" behind Volumio's file-serving routes: /volumio/http/index.js:402 and albumart.js. */
async function player() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "litgui-root-"));
  for (const d of ["run/litgui-ai", "var/lib/litgui-pair", "volumio/app/plugins", "mnt", "tmp", "data"]) fs.mkdirSync(path.join(root, d), { recursive: true });
  const at = (p) => slash(root) + p;
  const app = express();
  app.use("/music", express.static(root));
  // albumart.js processExpressRequestDirect: answers with fs.readFile of any path that exists; no
  // dot-name rule, no ".." rule. `sourceicon` / `sectionimage` are appended to the plugin dirs,
  // `path` to /mnt unless it starts with /tmp/.
  app.get("/albumartd", (req, res) => {
    const { sourceicon, sectionimage } = req.query;
    let file = null;
    if (typeof req.query.path === "string") {
      const p = decodeURIComponent(req.query.path).replace("music-library/", "").replace("mnt/", "");
      file = at(p.startsWith("/tmp/") ? p : `/mnt${p.startsWith("/") ? "" : "/"}${p}`);
    } else if (sourceicon || sectionimage) {
      file = at("/volumio/app/plugins/") + (sourceicon || sectionimage);
    }
    if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) return res.status(404).end();
    fs.readFile(file, (e, data) => (e ? res.status(500).end() : res.end(data, "binary")));
  });
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  const get = (url) => new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port: server.address().port, path: url }, (res) => {
      let body = "";
      res.setEncoding("latin1").on("data", (c) => (body += c)).on("end", () => resolve(body));
    }).on("error", reject);
  });
  return {
    root,
    aiDir: path.join(root, "run", "litgui-ai"),
    pairDir: path.join(root, "var", "lib", "litgui-pair"),
    /** Every URL that gives back one of `secrets`, over every name present in `dir` (a path under /). */
    async leaks(dir, secrets) {
      const found = [];
      const names = fs.readdirSync(path.join(root, dir));
      assert.ok(names.length, `nothing published in ${dir}`);
      for (const name of names) {
        const p = `${dir}/${name}`;
        for (const url of [
          `/music/${p}`, `/music/${p}/`, `/music/${p}/.`, `/music//${p}`, `/music/${p.replace(/[^/]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`,
          `/albumartd?sourceicon=../../../${p}`, `/albumartd?sectionimage=../../../${p}`,
          `/albumartd?path=/../${p}`, `/albumartd?path=/tmp/../${p}`,
        ]) {
          const body = await get(url);
          if (secrets.some((s) => body.includes(s) || body.includes(Buffer.from(s, "utf16le").toString("latin1")))) found.push(url);
        }
      }
      return found;
    },
    close() {
      server.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function withPlayer(fn) {
  return async () => {
    const p = await player();
    const env = makeEnv();
    try {
      await fn(p, env);
    } finally {
      env.cleanup();
      p.close();
    }
  };
}

// ── the AI keys ───────────────────────────────────────────────────────────────

/** The wrapper of `rev` publishes a token 200's AI fields (its real json_parse + ai_write). */
function publish(rev, p, env) {
  env.t = Date.now();
  env.writeToken();
  const [exp, aiToken, aiRouteKey, aiRouteKeyNext, aiOwner, epoch, iat] = fs.readFileSync(env.tokenFile, "utf8").trim().split(" ");
  bash(`source "$W"; AI_DIR="$D"; AI_TOKEN_FILE="$AI_DIR/token"
    json_parse "$BODY" aiToken aiTokenExp aiRouteKey aiRouteKeyNext aiOwner aiPairEpoch aiIat; ai_write`, {
    W: slash(path.join(src[rev], "litgui-tunnel-wrapper.sh")),
    D: slash(p.aiDir),
    BODY: JSON.stringify({ aiToken, aiTokenExp: Number(exp), aiRouteKey, aiRouteKeyNext, aiOwner, aiPairEpoch: Number(epoch), aiIat: Number(iat) }),
  });
  return [aiToken, aiRouteKey, aiRouteKeyNext];
}

/** The plugin of `rev`, with its real file access, answers a signed status. */
async function askPlugin(rev, p, env) {
  const { AiRadio } = createRequire(path.join(src[rev], "index.js"))("./ai-radio.js");
  const tokenFile = path.join(p.aiDir, "token");
  const { uid, gid } = fs.lstatSync(tokenFile);
  const ai = new AiRadio({ tokenFile, dataDir: path.join(p.root, "data"), tunnelUid: uid, volumioGid: gid, volumio: env.volumio, apiBase: () => env.apiBase });
  ai.start();
  try {
    return await ai.handle(env.req("status")).then(() => "ok", (e) => e);
  } finally {
    ai.stop();
  }
}

test("AI keys: no route returns what the wrapper publishes; the plugin reads it without opening a file", withPlayer(async (p, env) => {
  const secrets = publish("now", p, env);
  assert.deepEqual(await p.leaks("run/litgui-ai", secrets), []);
  // an open descriptor would be readable at /proc/<pid>/fd/<n> through the same routes
  const opened = [];
  const realOpen = fs.openSync;
  fs.openSync = (f, ...a) => { opened.push(String(f)); return realOpen(f, ...a); };
  try {
    assert.equal(await askPlugin("now", p, env), "ok");
  } finally {
    fs.openSync = realOpen;
  }
  assert.deepEqual(opened.filter((f) => slash(f).includes("/litgui-ai/")), []);
}));

test(`AI keys: the ${OLD_REV} wrapper's file is returned by the static route and by /albumartd`, withPlayer(async (p, env) => {
  const secrets = publish("old", p, env);
  const urls = (await p.leaks("run/litgui-ai", secrets)).join("\n");
  for (const r of ["/music/run", "sourceicon=", "sectionimage=", "path=/../", "path=/tmp/../"]) assert.ok(urls.includes(r), `${r} not in\n${urls}`);
}));

test("a dot name would only close the static route", withPlayer(async (p) => {
  fs.writeFileSync(path.join(p.aiDir, ".token"), "KEYS");
  const urls = await p.leaks("run/litgui-ai", ["KEYS"]);
  assert.ok(urls.length && urls.every((u) => !u.startsWith("/music")), urls.join("\n"));
}));

test("upgrade: old plugin + new wrapper, new plugin + old wrapper -> ai_not_ready; both new -> works again", withPlayer(async (p, env) => {
  publish("now", p, env);
  assert.equal(await askPlugin("old", p, env), "ai_not_ready");
  fs.rmSync(path.join(p.aiDir, "token"));
  publish("old", p, env);
  assert.equal(await askPlugin("now", p, env), "ai_not_ready");
  const secrets = publish("now", p, env); // the new wrapper replaces the old file
  assert.deepEqual(await p.leaks("run/litgui-ai", secrets), []);
  assert.equal(await askPlugin("now", p, env), "ok");
}));

// ── the pairing code ──────────────────────────────────────────────────────────

const ORIGIN = "https://preview.litgui.test";

/** POST /api/pair on the real plugin server of `rev`, dropping into the player's pairing dir. */
async function pair(rev, p, code) {
  const Controller = createRequire(path.join(src[rev], "index.js"))("./index.js");
  const noop = () => {};
  const c = new Controller({ coreCommand: {}, logger: { info: noop, warn: noop, error: noop }, configManager: {} });
  c.statusFile = path.join(p.root, "status.json");
  c.apiBaseFile = path.join(p.root, "api-base");
  c.pairDir = p.pairDir;
  fs.writeFileSync(c.statusFile, JSON.stringify({ state: "idle", origin: ORIGIN }));
  fs.writeFileSync(c.apiBaseFile, `${ORIGIN}\n`);
  c.port = await new Promise((r) => { const s = http.createServer().listen(0, () => { const { port } = s.address(); s.close(() => r(port)); }); });
  c._startExpress();
  try {
    let body = { code };
    if (rev === "now") { // the page encrypts it, and only while linking is open
      c.linkWindow.open();
      while (!c.pairKey) await new Promise((r) => setTimeout(r, 20));
      body = { sealed: sealCode(code, c.pairKey.modulus) };
    }
    const r = await fetch(`http://127.0.0.1:${c.port}/api/pair`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(r.status, 200, await r.text());
  } finally {
    c.expressServer.closeAllConnections();
    c.expressServer.close();
  }
}

/** The new wrapper takes the drop: "<code>|<refusal>". */
const takeCode = (p) => bash(`source "$W"; PAIR_DIR="$D"; API_BASE="$O"; take_code; printf '%s|%s' "$CODE_IN" "$CODE_DROP"`, {
  W: slash(path.join(src.now, "litgui-tunnel-wrapper.sh")), D: slash(p.pairDir), O: ORIGIN,
});

test("pairing code: no route returns it; the wrapper receives it", withPlayer(async (p) => {
  await pair("now", p, "PAIR1234");
  assert.deepEqual(await p.leaks("var/lib/litgui-pair", ["PAIR1234"]), []);
  assert.equal(takeCode(p), "PAIR1234|");
  assert.deepEqual(fs.readdirSync(p.pairDir), []);
}));

test(`pairing code: the ${OLD_REV} plugin's drop is returned by the routes; the new wrapper deletes it unread`, withPlayer(async (p) => {
  await pair("old", p, "PAIR1234");
  assert.notDeepEqual(await p.leaks("var/lib/litgui-pair", ["PAIR1234"]), []);
  assert.equal(takeCode(p), "|untagged");
  assert.deepEqual(fs.readdirSync(p.pairDir), []);
}));
