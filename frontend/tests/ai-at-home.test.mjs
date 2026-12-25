// AI playlists at home: what the sheet offers on the LAN page and in Home Assistant, in the phone app, and in the
// cloud player opened for it. Run: npm test   (in frontend/)
import { test } from "node:test";
import assert from "node:assert/strict";
import { bare } from "./helpers/fake-hass.mjs";
import "../src/volumio-panel.js";
import { aiCard } from "../src/utils/cloud-labels.js";

const Panel = customElements.get("volumio-panel");
const Sheet = customElements.get("litgui-ai-sheet");
const ID = "0b6f6a0e-3c1a-4c8e-9a43-0d6a1f0c2b11";
const linked = { state: "running", deviceId: ID, apiBase: "https://preview.litgui.com" };

/** A template's text with its values. */
const spell = (v) => (Array.isArray(v) ? v.map(spell).join("") : v?.strings ? v.strings.reduce((o, x, i) => o + x + spell(v.values[i]), "") : ["string", "number"].includes(typeof v) ? String(v) : "");

test("LAN page: one link, to this player in the cloud player with its AI sheet; it carries nothing but the id", () => {
  const url = new URL(aiCard(linked).href);
  assert.equal(url.origin + url.pathname, "https://preview.litgui.com/open");
  assert.deepEqual([...url.searchParams], [["device", ID], ["path", "/?ai=1"]]);
});

test("LAN page: a player that isn't linked, can't say or has odd values gets a line and no such link", () => {
  assert.match(aiCard({ ...linked, state: "idle", deviceId: "" }).text, /isn't linked to a LitGUI account/);
  assert.match(aiCard(undefined).text, /Checking/);
  assert.match(aiCard(null).text, /isn't running/);
  for (const s of [undefined, null, { state: "idle", deviceId: ID, apiBase: linked.apiBase }, { ...linked, apiBase: "javascript:alert(1)" }, { ...linked, apiBase: "http://preview.litgui.com" }]) assert.equal(aiCard(s).href, undefined);
  for (const apiBase of ["https://evil.example", "https://litgui.com.evil.example", "https://preview.litgui.dev"]) {
    for (const deviceId of [ID, ""]) assert.equal(aiCard({ ...linked, apiBase, deviceId }).href, undefined, "only LitGUI's own sites");
  }
  for (const card of [aiCard({ ...linked, state: "server_mismatch" }), aiCard({ ...linked, state: "server_mismatch" }, "Den")]) {
    assert.match(card.text, /set up for a different LitGUI server/);
    assert.equal(card.href, undefined);
  }
  assert.equal(aiCard({ ...linked, deviceId: "x&path=//evil.example" }).href, "https://preview.litgui.com/dashboard");
});

test("LAN page: only a player that says so isn't linked; one that is starting or in trouble isn't ready; before the first answer it is checked", () => {
  for (const state of ["idle", "revoked"]) assert.match(aiCard({ state }).text, /isn't linked/, state);
  for (const s of [{ state: "starting" }, { state: "error", detail: "tunnel process exited" }, { state: "claiming" }]) {
    for (const card of [aiCard({ ...linked, ...s }), aiCard(s, "Den")]) assert.match(card.text, /isn't ready/, s.state);
  }
  assert.match(bare(Panel, { _mode: "volumio", _cloudStatus: null })._aiCard().text, /Checking/);
  assert.match(bare(Panel, { _mode: "volumio", _cloudStatus: { state: "unavailable" } })._aiCard().text, /isn't running/);
});

test("app: a link the server refuses is said with the button to link again", async () => {
  const s = sheet({ mode: "app", adapter: { aiRequest: async () => ({ status: 401, body: { error: "token_invalid" } }) } });
  s.updated(new Map([["open", false]]));
  await new Promise((r) => setImmediate(r));
  assert.match(spell(s.render()), /Link it again.*Re-link/s);
  s.disconnectedCallback();
});

test("Home Assistant: the dashboard, naming the player to open there; only on LitGUI's own sites", () => {
  const p = (fields) => bare(Panel, { _mode: "ha", hass: { user: { is_admin: true } }, _activeDeviceId: "b", _devices: [{ config_entry_id: "a", name: "Office" }, { config_entry_id: "b", name: "Den" }], ...fields });
  const { deviceId, ...status } = linked;
  const at = (s) => p({ _haCloud: [{ config_entry_id: "b", status: s }] })._aiCard();
  assert.equal(at(status).href, "https://preview.litgui.com/dashboard");
  assert.match(at(status).text, /open “Den”, then AI/);
  assert.equal(at({ ...status, apiBase: "https://evil.example" }).href, undefined);
  assert.match(at({ state: "idle" }).text, /isn't linked/);
  assert.match(p({ _haCloud: undefined })._aiCard().text, /Checking/);
  assert.match(p({ hass: { user: { is_admin: false } }, _haCloud: undefined })._aiCard().text, /administrator/);
});

function sheet(fields) {
  const s = bare(Sheet, { open: true, card: null, needsLink: null, track: null, _session: null, _tick: 0, _menu: false, told: [], ...fields });
  s.dispatchEvent = (e) => s.told.push(e.type);
  return s;
}

test("LAN page and Home Assistant: the sheet shows the card and asks nothing", () => {
  for (const mode of ["volumio", "ha"]) {
    let asked = 0;
    const s = sheet({ mode, card: aiCard(linked), adapter: { aiRequest: () => { asked++; } } });
    s.updated(new Map([["open", false]]));
    assert.equal(s._session, null);
    assert.equal(asked, 0);
    assert.match(spell(s.render()), /https:\/\/preview\.litgui\.com\/open\?device=.*Open AI playlists/s);
  }
});

test("app: without a link the sheet says what is needed and offers it; once linked it asks for the status, and builds nothing", async () => {
  const asked = [];
  const s = sheet({ mode: "app", needsLink: { text: "Needs a link.", button: "Link this phone" }, adapter: { aiRequest: async (b) => { asked.push(b); return { status: 0, body: { error: "no_internet" } }; } } });
  s.updated(new Map([["open", false]]));
  assert.deepEqual(asked, []);
  assert.match(spell(s.render()), /Needs a link\..*Link this phone/s);
  const before = s.needsLink;
  s.needsLink = null;
  s.updated(new Map([["needsLink", before]]));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(asked, [{ op: "status" }]);
  assert.match(s._session.message, /need the internet, also at home/);
  s.updated(new Map([["needsLink", undefined]]));
  assert.equal(asked.length, 1, "an unchanged link asks nothing again");
  s.disconnectedCallback();
});

test("app: the phone's back button closes the sheet first", () => {
  const p = bare(Panel, { _mode: "app", _isMobile: true, _ctxOpen: false, _showNavFlyout: false, _aiOpen: true, _showQueue: true, shadowRoot: null });
  assert.equal(p.handleBack(), true);
  assert.deepEqual([p._aiOpen, p._showQueue], [false, true]);
});

test("cloud player opened with ?ai=1: the address is cleaned, and the sheet opens once the player is there", () => {
  const saved = { window: globalThis.window, history: globalThis.history };
  const seen = [];
  const open = (search) => {
    globalThis.window = { ...saved.window, location: { href: `https://${ID}.litgui.dev/${search}` } };
    globalThis.history = { state: null, replaceState: (_s, _t, url) => seen.push(url) };
  };
  try {
    const p = bare(Panel, { _mode: "cloud", _isMobile: true, _showQueue: true, _aiOpen: false, _aiWanted: undefined, _adapter: { ready: false } });
    open("?ai=1&x=2");
    p._aiWanted = p._takeAiParam();
    assert.equal(p._aiWanted, true);
    assert.deepEqual(seen, ["/?x=2"]);
    p._openWantedAi();
    assert.equal(p._aiOpen, false);
    p._adapter.ready = true;
    p._openWantedAi();
    assert.deepEqual([p._aiOpen, p._showQueue], [true, false]);
    p._aiOpen = false;
    p._openWantedAi();
    assert.equal(p._aiOpen, false, "only once");
    open("");
    assert.equal(p._takeAiParam(), false);
    assert.equal(seen.length, 1);
  } finally {
    Object.assign(globalThis, saved);
  }
});
