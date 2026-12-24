// Art addresses and types, and what the settings panel says about linking the player.
// Run: npm test --prefix frontend
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { resolveArt, resolvePlayerArt } from "../src/utils/format-utils.js";
import { loadArt, releaseArt } from "../src/utils/art-loader.js";
import { LINK_COMMAND } from "../src/utils/cloud-labels.js";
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

const saved = { fetch: globalThis.fetch, create: URL.createObjectURL, revoke: URL.revokeObjectURL };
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

// ── linking ─────────────────────────────────────────────────────

function flatten(v) {
  if (v == null || v === false || typeof v === "function") return "";
  if (Array.isArray(v)) return v.map(flatten).join("");
  if (v.strings && v.values) return v.strings.reduce((out, s, i) => out + s + (i < v.values.length ? flatten(v.values[i]) : ""), "");
  return typeof v === "object" ? "" : String(v);
}

function settings(cloudStatus, standalone = true) {
  const panel = new (customElements.get("volumio-settings-panel"))();
  Object.assign(panel, { standalone, cloudStatus, aboutInfo: { volumioUrl: PLAYER } });
  return flatten(panel.render());
}

const ID = "0b6f6a0e-3c1a-4c8e-9a43-0d6a1f0c2b11";
const status = (state) => ({ state, detail: "", name: "Den", deviceId: ID, origin: "https://litgui.com", apiBase: "https://litgui.com" });
const hasSteps = (out) => out.includes("http://192.168.1.20:3000/dev") && out.includes("ssh volumio@192.168.1.20") && out.includes(LINK_COMMAND) && out.includes("Switch SSH off again");

test("the panel takes no pairing code; an unlinked player gives the whole way to link it", () => {
  for (const state of ["idle", "error"]) {
    const out = settings(status(state));
    assert.doesNotMatch(out, /<input[^>]*type="text"|<button class="btn"/);
    assert.ok(hasSteps(out), state);
    assert.doesNotMatch(out, /Not on your dashboard/);
  }
});

test("a linked player shows the dashboard's name and ID for it, and the way to take it back", () => {
  for (const state of ["running", "waiting-tunnel", "lapsed"]) {
    const out = settings(status(state));
    assert.ok(out.includes(`On the dashboard: "Den", ID ${ID}`), state);
    assert.match(out, /Not on your dashboard\?/);
    assert.ok(hasSteps(out), state);
    assert.match(out, /Open your LitGUI dashboard on litgui\.com/);
  }
  assert.ok(settings({ ...status("waiting-tunnel"), name: "" }).includes(`On the dashboard: ID ${ID}`));
});

test("no linking help while neither applies, nor outside the player's own page", () => {
  for (const state of ["claiming", "unavailable", "unsupported", "starting", "revoked"]) {
    assert.ok(!settings(status(state)).includes(LINK_COMMAND), state);
  }
  assert.ok(!settings(status("running"), false).includes(LINK_COMMAND));
});
