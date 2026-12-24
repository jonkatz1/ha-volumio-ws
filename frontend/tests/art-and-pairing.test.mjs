// Art addresses and types, and the pairing part of the settings panel: in a frame, and once linked.
// Run: npm test --prefix frontend
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { resolveArt, resolvePlayerArt } from "../src/utils/format-utils.js";
import { loadArt, releaseArt } from "../src/utils/art-loader.js";
import { NOT_YOURS_HINT } from "../src/utils/cloud-labels.js";
import "../src/components/settings-panel.js";

const PLAYER = "http://192.168.1.20:3000";
const proxied = (path) => `/api/volumio_ws/art?entry=e1&path=${Buffer.from(path).toString("base64url")}`;

// ── addresses ───────────────────────────────────────────────────

test("art, HA: a path from the player goes to the player, whatever it looks like", () => {
  for (const path of ["/albumart?web=a/b", "/api/states?k=1", "/api/../auth/x", "/api/media_player_proxy/media_player.x?token=t"]) {
    assert.equal(resolveArt(path, PLAYER, "e1"), proxied(path), path);
  }
  for (const path of ["/api/volumio_ws/../states", "/api/volumio_ws/art?entry=e1&path=x/../..", "/api/volumio_ws/art?entry=e1&path=eA&x=1"]) {
    assert.equal(resolveArt(path, PLAYER, "e1"), proxied(path), path);
  }
});

test("art, HA: resolving twice gives the same address; public art stays as it is", () => {
  const once = resolveArt("/albumart?web=Fred again..".replace(" ", "%20"), PLAYER, "e1");
  assert.equal(resolveArt(once, PLAYER, "e1"), once);
  assert.equal(resolveArt(`${PLAYER}/albumart?x`, PLAYER, "e1"), proxied("/albumart?x"));
  for (const url of ["https://static.qobuz.com/a.jpg", "http://logos.example.com/a.png"]) assert.equal(resolveArt(url, PLAYER, "e1"), url);
});

test("art, LAN and cloud: a path is a path on the player", () => {
  assert.equal(resolveArt("/albumart?x", PLAYER, ""), `${PLAYER}/albumart?x`);
  assert.equal(resolveArt("/api/v1/x", PLAYER, ""), `${PLAYER}/api/v1/x`);
});

test("current track: HA's own picture passes; without one the browser loads the player's art", () => {
  const picture = "/api/media_player_proxy/media_player.den?token=t&cache=c";
  const s = { state: "playing", albumArt: picture, rawAlbumart: "/albumart?x" };
  assert.equal(resolvePlayerArt(s, "e1"), picture);
  assert.equal(resolvePlayerArt({ ...s, albumArt: "" }, "e1"), proxied("/albumart?x"));
  assert.equal(resolvePlayerArt({ ...s, albumArt: "", rawAlbumart: "http://192.168.1.50:9790/a.jpg" }, "e1"), "http://192.168.1.50:9790/a.jpg");
  assert.equal(resolvePlayerArt({ ...s, state: "off", albumArt: "" }, "e1"), "");
  // LAN: the adapter already made it absolute
  assert.equal(resolvePlayerArt({ state: "play", albumArt: `${PLAYER}/albumart?x`, rawAlbumart: "/albumart?x" }, ""), `${PLAYER}/albumart?x`);
  assert.equal(resolvePlayerArt({ state: "play", albumArt: "", rawAlbumart: "" }, ""), "");
});

// ── types ───────────────────────────────────────────────────────

const saved = { fetch: globalThis.fetch, create: URL.createObjectURL, revoke: URL.revokeObjectURL, window: globalThis.window };
let blobs;
beforeEach(() => {
  blobs = [];
  URL.createObjectURL = (b) => `blob:page/${blobs.push(b)}`;
  URL.revokeObjectURL = () => {};
});
afterEach(() => {
  globalThis.fetch = saved.fetch;
  URL.createObjectURL = saved.create;
  URL.revokeObjectURL = saved.revoke;
  if (saved.window === undefined) delete globalThis.window;
  else globalThis.window = saved.window;
});

async function load(type, body = "bytes") {
  globalThis.fetch = async () => new Response(new TextEncoder().encode(body), { headers: type ? { "Content-Type": type } : {} });
  const src = `https://art.example/${type}`;
  const url = await loadArt(src);
  releaseArt(src);
  return url;
}

test("downloaded art: raster pictures keep their type", async () => {
  for (const type of ["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif"]) {
    assert.match(await load(type), /^blob:/);
    assert.equal(blobs.at(-1).type, type);
  }
});

test("downloaded art: an SVG icon never gets an address of this page's origin", async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>';
  const url = await load("image/svg+xml; charset=utf-8", svg);
  assert.equal(url, `data:image/svg+xml,${encodeURIComponent(svg)}`);
  assert.equal(blobs.length, 0);
});

test("downloaded art: any other type is dropped, the bytes stay", async () => {
  for (const type of ["text/html", "application/xhtml+xml", "image/foo+xml", "text/xml", "binary/octet-stream", ""]) {
    assert.match(await load(type), /^blob:/, type);
    assert.equal(blobs.at(-1).type, "application/octet-stream", type);
    assert.equal(await blobs.at(-1).text(), "bytes");
  }
});

// ── pairing ─────────────────────────────────────────────────────

function flatten(v) {
  if (v == null || v === false || typeof v === "function") return "";
  if (Array.isArray(v)) return v.map(flatten).join("");
  if (v.strings && v.values) return v.strings.reduce((out, s, i) => out + s + (i < v.values.length ? flatten(v.values[i]) : ""), "");
  return typeof v === "object" ? "" : String(v);
}

function settings(cloudStatus, { framed = false, standalone = true } = {}) {
  const self = { location: { href: "http://volumio.local:3000/settings" } };
  self.self = self;
  self.top = framed ? {} : self;
  globalThis.window = self;
  const panel = new (customElements.get("volumio-settings-panel"))();
  Object.assign(panel, { standalone, cloudStatus });
  return flatten(panel.render());
}

const waiting = { state: "idle", detail: "", origin: "https://litgui.com", apiBase: "https://litgui.com" };

test("pairing: the code field shows on LitGUI's own page and never inside another page", () => {
  for (const state of ["idle", "error"]) {
    assert.match(settings({ ...waiting, state }), /class="pair-input"/);
    const framed = settings({ ...waiting, state }, { framed: true });
    assert.doesNotMatch(framed, /pair-input|class="btn"/);
    assert.match(framed, /Pairing is off while LitGUI is shown inside another page/);
    assert.match(framed, /href=http:\/\/volumio\.local:3000\/settings target="_blank"/);
  }
  assert.doesNotMatch(settings({ ...waiting, state: "running" }, { framed: true }), /Pairing is off/);
});

test("a linked player says how to tell whose it is and how to take it back; an unlinked one doesn't", () => {
  for (const state of ["running", "waiting-tunnel", "lapsed"]) {
    const out = settings({ ...waiting, state, name: "Den" });
    assert.ok(out.includes(NOT_YOURS_HINT), state);
    assert.match(out, /Open your LitGUI dashboard on litgui\.com/);
  }
  for (const state of ["idle", "error", "claiming", "unavailable", "unsupported", "starting", "revoked"]) {
    assert.ok(!settings({ ...waiting, state }).includes(NOT_YOURS_HINT), state);
  }
  assert.ok(!settings({ ...waiting, state: "running" }, { standalone: false }).includes(NOT_YOURS_HINT));
});
