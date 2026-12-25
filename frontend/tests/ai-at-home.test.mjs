// AI playlists on the player's own page: the way to them in the cloud player, and nothing at all while LitGUI has AI
// off; and the cloud player opened for them. Run: npm test   (in frontend/)
import { test } from "node:test";
import assert from "node:assert/strict";
import { bare } from "./helpers/fake-hass.mjs";

globalThis.window ??= { location: { hostname: "player", port: "7777", search: "" }, innerWidth: 1200, addEventListener() {}, removeEventListener() {} };
await import("../src/volumio-panel.js");
const { aiCard } = await import("../src/utils/cloud-labels.js");

const Panel = customElements.get("volumio-panel");
const Sheet = customElements.get("litgui-ai-sheet");
const ID = "0b6f6a0e-3c1a-4c8e-9a43-0d6a1f0c2b11";
const on = { state: "running", deviceId: ID, apiBase: "https://litgui.com", ai: true };
const { ai, ...before } = on; // the status of a plugin without AI

/** A template's text with its values. */
const spell = (v) => (Array.isArray(v) ? v.map(spell).join("") : v?.strings ? v.strings.reduce((o, x, i) => o + x + spell(v.values[i]), "") : ["string", "number"].includes(typeof v) ? String(v) : "");

test("AI off at LitGUI, or no account, or Volumio 3: the queue has no AI button; on: it has", () => {
  const button = (status, mode = "volumio") => {
    const p = new Panel();
    Object.assign(p, { _mode: mode, _cloudStatus: status, _adapter: { getState: () => ({}), getVolumioUrl: () => "" } });
    return spell(p._renderQueuePanel()).includes("AI");
  };
  for (const status of [null, { state: "unavailable" }, { state: "unsupported", detail: "needs Volumio 4", ai: false }, { state: "idle", ai: false }, { ...on, ai: false }, before]) {
    assert.equal(button(status), false, JSON.stringify(status));
  }
  assert.equal(button(on), true);
  assert.equal(button(null, "cloud"), true, "there the sheet says it");
  assert.equal(button(null, "ha"), false);
  assert.deepEqual(aiCard({ ...on, ai: false }), { text: "AI playlists aren't available on this player right now." });
});

test("one link, to this player in the cloud player with its AI sheet; it carries nothing but the id", () => {
  const url = new URL(aiCard(on).href);
  assert.equal(url.origin + url.pathname, "https://litgui.com/open");
  assert.deepEqual([...url.searchParams], [["device", ID], ["path", "/?ai=1"]]);
});

test("the link leads only to LitGUI's own sites; without a usable id, to the dashboard", () => {
  for (const apiBase of [null, "javascript:alert(1)", "http://litgui.com", "https://evil.example", "https://litgui.com.evil.example", "https://preview.litgui.dev"]) {
    for (const deviceId of [ID, ""]) assert.equal(aiCard({ ...on, apiBase, deviceId }).href, undefined, String(apiBase));
  }
  for (const deviceId of ["", "x&path=//evil.example", undefined]) assert.equal(aiCard({ ...on, deviceId }).href, "https://litgui.com/dashboard");
});

test("the player's own page asks for nothing: the sheet only shows the way", () => {
  let asked = 0;
  const s = bare(Sheet, { open: true, mode: "volumio", card: aiCard(on), needsLink: null, track: null, _session: null, _tick: 0, _menu: false, adapter: { aiRequest: () => { asked++; } } });
  s.updated(new Map([["open", false]]));
  assert.deepEqual([s._session, asked], [null, 0]);
  assert.match(spell(s.render()), /https:\/\/litgui\.com\/open\?device=.*Open AI playlists/s);
});

test("cloud player opened with ?ai=1: the address is cleaned, and the sheet opens once, when the player is there", () => {
  const saved = { window: globalThis.window, history: globalThis.history };
  const seen = [];
  const at = (search) => {
    globalThis.window = { ...saved.window, location: { href: `https://${ID}.litgui.app/${search}` } };
    globalThis.history = { state: null, replaceState: (_s, _t, url) => seen.push(url) };
  };
  try {
    const p = bare(Panel, { _mode: "cloud", _isMobile: true, _showQueue: true, _aiOpen: false, _aiWanted: undefined, _adapter: { ready: false } });
    at("?ai=1&x=2");
    p._aiWanted = p._takeAiParam();
    assert.deepEqual([p._aiWanted, ...seen], ["1", "/?x=2"]);
    p._openWantedAi();
    assert.equal(p._aiOpen, false);
    p._adapter.ready = true;
    p._openWantedAi();
    assert.deepEqual([p._aiOpen, p._showQueue], [true, false]);
    p._aiOpen = false;
    p._openWantedAi();
    assert.equal(p._aiOpen, false);
    at("");
    assert.equal(p._takeAiParam(), null);
    at("?ai=other");
    assert.equal(p._takeAiParam(), null);
  } finally {
    Object.assign(globalThis, saved);
  }
});
