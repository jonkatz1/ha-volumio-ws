// Art addresses and types, and the pairing part of the settings panel: in a frame, and once linked.
// Run: npm test --prefix frontend
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { resolveArt, resolvePlayerArt } from "../src/utils/format-utils.js";
import { loadArt, releaseArt } from "../src/utils/art-loader.js";
import { VolumioAdapter } from "../src/adapters/volumio-adapter.js";
import { constants, generateKeyPairSync, privateDecrypt } from "node:crypto";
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
  Object.assign(panel, { standalone, cloudStatus, aboutInfo: { volumioUrl: PLAYER } });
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

test("pairing: while linking is off the page says how to switch it on, and takes no code", () => {
  const out = settings({ ...waiting, linkOpen: false });
  assert.doesNotMatch(out, /pair-input/);
  assert.match(out, /Allow linking for 10 minutes/);
  assert.match(out, /href="http:\/\/192\.168\.1\.20:3000\/plugin\/user_interface-litgui"/);
  assert.match(settings({ ...waiting, linkOpen: true }), /pair-input/);
});

test("a player that can't have remote access says why, and takes no code", () => {
  const older = settings({ ...waiting, state: "unsupported", detail: "needs Volumio 4", linkOpen: true });
  assert.match(older, /Remote access needs Volumio 4\./);
  const cpu = settings({ ...waiting, state: "unsupported", detail: "no pinned cloudflared for architecture mips", linkOpen: true });
  assert.match(cpu, /unsupported processor/);
  for (const out of [older, cpu]) assert.doesNotMatch(out, /pair-input|Linking is off/);
});

test("where the page sends people to Volumio, it says what to do while LitGUI is the active interface", () => {
  for (const status of [{ ...waiting, linkOpen: false }, { ...waiting, state: "running", deviceId: "x" }]) {
    const out = settings(status);
    const hint = out.indexOf('first choose another interface under "Switch active interface" above');
    assert.ok(hint > 0 && out.indexOf("Switch active interface") < hint, "the switch is above the hint");
  }
});

test("a linked player shows the dashboard's name and ID for it and what to do when it isn't there", () => {
  const ID = "0b6f6a0e-3c1a-4c8e-9a43-0d6a1f0c2b11";
  for (const state of ["running", "waiting-tunnel", "lapsed"]) {
    const out = settings({ ...waiting, state, name: "Den", deviceId: ID });
    assert.ok(out.includes(`On the dashboard: "Den", ID ${ID}`), state);
    assert.match(out, /linked to someone else's account: uninstall LitGUI/);
    assert.match(out, /Open your LitGUI dashboard on litgui\.com/);
  }
  const crashed = settings({ ...waiting, state: "error", detail: "tunnel process exited", claimed: true, linkOpen: true, name: "Den", deviceId: ID });
  assert.match(crashed, /On the dashboard: "Den"/);
  assert.doesNotMatch(crashed, /pair-input|Linking is off/);
  assert.ok(settings({ ...waiting, state: "running", name: "", deviceId: ID }).includes(`On the dashboard: ID ${ID}`));
  for (const state of ["idle", "error", "claiming", "unavailable", "unsupported", "starting", "revoked"]) {
    assert.doesNotMatch(settings({ ...waiting, state }), /On the dashboard/, state);
  }
  assert.doesNotMatch(settings({ ...waiting, state: "running", deviceId: ID }, { standalone: false }), /On the dashboard/);
});

test("the code leaves the page encrypted to the key the player shows at that moment", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pairKey = publicKey.export({ type: "pkcs1", format: "der" }).subarray(9, 265).toString("base64");
  const sent = [];
  let cloud = { ...waiting, linkOpen: true, pairKey };
  globalThis.fetch = async (url, init) => {
    if (init) sent.push([url, init.body]);
    return Response.json(url.endsWith("/api/cloud") ? cloud : { accepted: true });
  };
  const adapter = new VolumioAdapter();
  adapter._cloudApiBaseUrl = "http://player:7777";
  for (const code of ["abcd-2345", "A", "X".repeat(33)]) {
    assert.equal((await adapter.submitPairCode(code, "https://litgui.com")).ok, true);
    const [url, body] = sent.pop();
    assert.equal(url, "http://player:7777/api/pair");
    const { sealed, ...rest } = JSON.parse(body);
    assert.deepEqual(rest, { origin: "https://litgui.com" });
    const plain = privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from(sealed, "base64"));
    assert.equal(plain.toString(), code.replace("-", ""));
  }
  for (const key of [null, undefined, "", "AAAA"]) {
    cloud = { ...cloud, pairKey: key };
    assert.equal((await adapter.submitPairCode("ABCD2345")).ok, false);
  }
  assert.equal(sent.length, 0, "no key, no code on the network");
});
