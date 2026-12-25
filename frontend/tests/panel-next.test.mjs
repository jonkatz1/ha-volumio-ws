// Panel next: the LitGUI account row in each mode, the HA player picker (every player with an
// online/offline dot, switching), and HA's read-only LitGUI Cloud card. Template results are
// flattened to text like volumio-panel-offline.test.mjs. Run: node --test frontend/tests
import { test } from "node:test";
import assert from "node:assert/strict";
import "../src/volumio-panel.js";
import { HAAdapter } from "../src/adapters/ha-adapter.js";
import { cloudPairingLabel, playerPageUrl } from "../src/utils/cloud-labels.js";
import { KEY, storage, A, B, C, flush, slowHass, settle, bare } from "./helpers/fake-hass.mjs";

const Panel = customElements.get("volumio-panel");
const TopBar = customElements.get("volumio-top-bar");
const Settings = customElements.get("volumio-settings-panel");

function flatten(v) {
  if (v == null || v === false || typeof v === "function") return "";
  if (Array.isArray(v)) return v.map(flatten).join("");
  if (v["_$litDirective$"] && Array.isArray(v.values[0])) return v.values[0].map((x) => flatten(v.values[2](x))).join(""); // repeat()
  if (v.strings && v.values) {
    return v.strings.reduce((out, s, i) => out + s + (i < v.values.length ? flatten(v.values[i]) : ""), "");
  }
  return typeof v === "object" ? "" : String(v);
}

const count = (s, re) => (s.match(re) || []).length;

function settings(fields) {
  return bare(Settings, {
    clickAction: "play_now",
    queueThumbnails: true,
    browseViewMode: "grid",
    aboutInfo: {},
    standalone: false,
    uiPort: "",
    cloudStatus: null,
    cloudPairPending: false,
    cloudPairError: "",
    siteOrigin: "",
    haCloud: null,
    ...fields,
  });
}

const render = (s) => flatten(s.render());
const NEW_TAB = 'target="_blank" rel="noopener noreferrer"';

// ── 1. Account row ──────────────────────────────────────────────

test("account row, LAN: one Manage account link to {apiBase}/dashboard, new tab, replacing the old small link", () => {
  const out = render(settings({
    standalone: true,
    cloudStatus: { state: "running", detail: "tunnel healthy", deviceId: "d", name: "Office", apiBase: "https://preview.litgui.com" },
  }));
  assert.match(out, /LitGUI account/);
  assert.match(out, new RegExp(`class="btn account-link" href=https://preview\\.litgui\\.com/dashboard ${NEW_TAB}>Manage account</a>`));
  assert.equal(count(out, /\/dashboard/g), 1);
  assert.doesNotMatch(out, /Open your LitGUI dashboard/);
});

test("account row, LAN: only for LitGUI's own sites, by their exact origin", () => {
  for (const apiBase of [undefined, null, "", "http://preview.litgui.com", "https://preview.litgui.com/x", "https://u@litgui.com", "javascript:alert(1)",
    "https://litgui.com.evil.example", "https://preview-litgui.com", "https://litgui.co", "https://www.litgui.com", "https://litgui.com:8443"]) {
    const out = render(settings({ standalone: true, cloudStatus: { state: "running", deviceId: "d", apiBase } }));
    assert.match(out, /Remote access/, String(apiBase));
    assert.doesNotMatch(out, /LitGUI account|Manage account|\/dashboard/, String(apiBase));
  }
});

test("account row, cloud: from the Worker-injected site origin; nothing without one", () => {
  const out = render(settings({ siteOrigin: "https://litgui.com" }));
  assert.match(out, /section-title">Account/);
  assert.match(out, new RegExp(`href=https://litgui\\.com/dashboard ${NEW_TAB}>Manage account</a>`));
  assert.doesNotMatch(out, /Remote access/); // the cloud player has no pairing section
  for (const siteOrigin of ["", "http://litgui.com", "https://litgui.com/x"]) {
    assert.doesNotMatch(render(settings({ siteOrigin })), /LitGUI account|\/dashboard/, siteOrigin);
  }
});

test("account row, panel: cloud mode reads <meta name=litgui-site>, LAN/HA never do", () => {
  const saved = globalThis.document;
  let content = "https://preview.litgui.com";
  globalThis.document = { querySelector: (sel) => (sel === 'meta[name="litgui-site"]' ? { content } : null) };
  try {
    const panel = (mode) => bare(Panel, {
      _mode: mode,
      _settingClickAction: "play_now",
      _settingQueueThumbnails: true,
      _settingBrowseViewMode: "grid",
      _cloudStatus: null,
      _cloudPairPending: false,
      _cloudPairError: "",
      _devices: [],
      _haCloud: undefined,
      _adapter: { getVolumioUrl: () => "", entityId: null },
    });
    const siteArg = (mode) => {
      const tr = panel(mode)._renderSettings();
      return tr.values[tr.strings.findIndex((s) => s.endsWith("site-origin="))];
    };
    assert.equal(siteArg("cloud"), "https://preview.litgui.com");
    assert.equal(siteArg("volumio"), "");
    assert.equal(siteArg("ha"), "");
    content = "https://evil.example/path";
    assert.equal(siteArg("cloud"), "");
  } finally {
    globalThis.document = saved;
  }
});

// ── 2. HA player picker ─────────────────────────────────────────

function topBar(fields) {
  return bare(TopBar, {
    devices: [],
    activeDeviceId: "",
    _deviceMenuOpen: false,
    activeView: "now-playing",
    _mobileSearchOpen: false,
    _searchValue: "",
    _recentSearches: [],
    ...fields,
  });
}

const on = (d) => ({ ...d, available: true });
const off = (d) => ({ ...d, available: false });

test("picker: nothing outside HA; one player shows its name and dot without a menu", () => {
  assert.equal(topBar({})._renderDeviceSelector(), "");
  const single = flatten(topBar({ devices: [on(A)], activeDeviceId: "a" })._renderDeviceSelector());
  assert.match(single, /device-dot online/);
  assert.match(single, />Office</);
  assert.doesNotMatch(single, /device-toggle|device-menu|<button/);
  const offline = flatten(topBar({ devices: [off(A)], activeDeviceId: "a", _deviceMenuOpen: true })._renderDeviceSelector());
  assert.match(offline, /device-dot offline/);
  assert.doesNotMatch(offline, /device-menu/);
});

test("picker: every player listed by name with its online/offline dot, active one checked", () => {
  const devices = [on(A), off(B), on(C)];
  const closed = flatten(topBar({ devices, activeDeviceId: "b" })._renderDeviceSelector());
  assert.match(closed, /class="device-toggle"/);
  assert.match(closed, /current: Living Room, offline/);
  assert.doesNotMatch(closed, /device-menu"/);

  const open = flatten(topBar({ devices, activeDeviceId: "b", _deviceMenuOpen: true })._renderDeviceSelector());
  const items = open.split('class="device-menu-item').slice(1);
  assert.equal(items.length, 3);
  assert.match(items[0], /aria-selected=false[\s\S]*device-dot online[\s\S]*>Office</);
  assert.match(items[1], /^ active[\s\S]*aria-selected=true[\s\S]*mdi:check[\s\S]*device-dot offline[\s\S]*>Living Room</);
  assert.match(items[2], /device-dot online[\s\S]*>Kitchen</);
});

test("picker: also on the mobile top bar", () => {
  const out = flatten(topBar({ devices: [on(A), on(B)], activeDeviceId: "a", mobile: true })._renderMobile());
  assert.match(out, /topbar mobile with-devices/);
  assert.match(out, /class="device-toggle"/);
  assert.doesNotMatch(flatten(topBar({ mobile: true })._renderMobile()), /with-devices|device-toggle/);
});

test("picker: device events carry availability and follow it without switching", async () => {
  storage.reset();
  const h = slowHass([A, B]);
  const adapter = new HAAdapter();
  const events = [];
  adapter.onDevicesChange((p) => events.push(p));
  await settle(adapter, h, { a: "playing", b: "idle" }, []);
  assert.deepEqual(events.at(-1).devices.map((d) => [d.config_entry_id, d.available]), [["a", true], ["b", true]]);

  const n = events.length;
  const subs = h.subs.length;
  adapter.updateHass(h.hass({ a: "playing", b: "unavailable" }));
  assert.equal(events.length, n + 1);
  assert.equal(events.at(-1).activeId, "a");
  assert.deepEqual(events.at(-1).devices.map((d) => d.available), [true, false]);
  adapter.updateHass(h.hass({ a: "paused", b: "unavailable" })); // no availability change: no event
  assert.equal(events.length, n + 1);
  assert.equal(h.subs.length, subs);
});

test("picker: picking another player switches through setDevice (saved, new activation, queue resubscribed)", async () => {
  storage.reset();
  const h = slowHass([A, B]);
  const adapter = new HAAdapter();
  await settle(adapter, h, { a: "playing", b: "idle" }, ["a0"]);
  const p = bare(Panel, { _adapter: adapter });
  const sent = [];
  const bar = topBar({ devices: [on(A), on(B)], activeDeviceId: "a", _deviceMenuOpen: true, dispatchEvent: (ev) => sent.push(ev) });
  const gen = adapter.deviceGeneration;

  bar._selectDevice("b");
  assert.equal(bar._deviceMenuOpen, false);
  assert.equal(sent[0].detail.config_entry_id, "b");
  const switching = p._onDeviceChange(sent[0]);
  await flush();
  assert.equal(adapter.getActiveDeviceId(), "b");
  assert.equal(storage.getItem(KEY), "b");
  assert.ok(adapter.deviceGeneration > gen);
  assert.equal(h.subs[0].unsubscribed, true);
  assert.equal(h.subs.at(-1).cei, "b");
  h.subs.at(-1).release();
  await flush();
  h.pending("queue_get").at(-1).reply({ queue: [] });
  await switching;
});

// ── 3. HA LitGUI Cloud card ─────────────────────────────────────

const RUNNING = { state: "running", detail: "tunnel healthy", deviceId: "d", name: "Office", origin: "https://preview.litgui.com", apiBase: "https://preview.litgui.com" };

function card(players) {
  return flatten(settings({ haCloud: players })._renderHaCloud());
}

function rows(out) {
  return out.split('class="setting-row ha-cloud-player"').slice(1);
}

test("HA card: paired player with a valid apiBase: state, dashboard link and the player's own page", () => {
  const [row] = rows(card([{ id: "a", name: "Office", host: "192.168.1.26", result: { ok: true, status: RUNNING } }]));
  assert.match(row, /status-dot dot-green/);
  assert.match(row, /Paired · Connected as "Office"/);
  assert.match(row, new RegExp(`href=https://preview\\.litgui\\.com/dashboard ${NEW_TAB}>Manage account</a>`));
  assert.match(row, new RegExp(`href=http://192\\.168\\.1\\.26:7777/ ${NEW_TAB}>Open player settings</a>`));
  assert.doesNotMatch(row, /<input|Pair</); // read-only: no pairing from HA
});

test("HA card: not paired, unknown-pairing states, invalid apiBase, unreachable and not-yet-fetched", () => {
  const out = card([
    { id: "a", name: "Office", host: "volumio.local", result: { ok: true, status: { state: "idle", detail: "waiting for pairing code", deviceId: "", apiBase: "https://litgui.com" } } },
    { id: "b", name: "Living Room", host: "10.0.0.2", result: { ok: true, status: { ...RUNNING, apiBase: "http://litgui.com" } } },
    { id: "c", name: "Kitchen", host: "10.0.0.3", result: { ok: false } },
    { id: "d", name: "Den", host: "10.0.0.4", result: undefined },
    { id: "e", name: "Attic", host: "10.0.0.5", result: { ok: true, status: { state: "unsupported", detail: "", deviceId: "" } } },
  ]);
  const [idle, badBase, unreachable, pending, unsupported] = rows(out);
  assert.match(idle, /cloud-state">Not paired</); // not "Not paired · Not paired"
  assert.match(idle, /dot-grey/);
  assert.match(idle, /litgui\.com\/dashboard/);
  assert.match(idle, /href=http:\/\/volumio\.local:7777\//);
  assert.doesNotMatch(badBase, /dashboard|Manage account/);
  assert.match(badBase, /Paired · Connected/);
  assert.match(unreachable, /Couldn't reach this player's LitGUI service/);
  assert.match(unreachable, /dot-grey/);
  assert.match(unreachable, /Open player settings/);
  assert.doesNotMatch(unreachable, /Manage account/);
  assert.match(pending, /Checking…/);
  assert.match(unsupported, /cloud-state">Remote access isn't supported/);
});

test("HA card: hidden without players; no page link for a host it can't form a URL from", () => {
  assert.equal(card(null), "");
  assert.equal(card([]), "");
  assert.doesNotMatch(card([{ id: "a", name: "x", host: "bad host/", result: { ok: false } }]), /Open player settings/);
  assert.equal(playerPageUrl("fe80::1"), "http://[fe80::1]:7777/");
  assert.equal(playerPageUrl("javascript:alert(1)"), null);
  assert.equal(cloudPairingLabel({ state: "revoked", detail: "verifying with server -- x" }), "Paired");
  assert.equal(cloudPairingLabel({ state: "revoked", detail: "" }), "Not paired");
  assert.equal(cloudPairingLabel({ state: "error", detail: "claim failed HTTP 400", deviceId: "d" }), "");
});

test("HA card data: the panel merges the integration's reply into the device list; failure and stale replies", async () => {
  const replies = [];
  const adapter = { fetchPlayersCloud: () => new Promise((r) => replies.push(r)) };
  const p = bare(Panel, {
    _adapter: adapter,
    _devices: [{ ...A, host: "10.0.0.1" }, { ...B, host: "10.0.0.2" }],
    _haCloud: undefined,
    _haCloudSeq: 0,
  });
  assert.deepEqual(p._haCloudPlayers().map((x) => x.result), [undefined, undefined]);

  const first = p._fetchHaCloud();
  const second = p._fetchHaCloud();
  replies[1]([{ config_entry_id: "a", status: RUNNING }, { config_entry_id: "b", status: null }]);
  await second;
  replies[0](null); // older reply, answered last: dropped
  await first;
  const players = p._haCloudPlayers();
  assert.deepEqual(players.map((x) => [x.id, x.name, x.host]), [["a", "Office", "10.0.0.1"], ["b", "Living Room", "10.0.0.2"]]);
  assert.deepEqual(players.map((x) => x.result), [{ ok: true, status: RUNNING }, { ok: false }]);

  p._fetchHaCloud();
  replies[2](null); // the integration couldn't answer at all
  await flush();
  assert.deepEqual(p._haCloudPlayers().map((x) => x.result), [{ ok: false }, { ok: false }]);
});

test("HA card data: the adapter asks the integration (volumio_ws/cloud_status), never the player; never throws", async () => {
  const sent = [];
  let reply = { players: [{ config_entry_id: "a", status: RUNNING }] };
  const adapter = new HAAdapter();
  adapter._hass = {
    connection: {
      async sendMessagePromise(msg) {
        sent.push(msg);
        if (reply instanceof Error) throw reply;
        return reply;
      },
    },
  };
  assert.deepEqual(await adapter.fetchPlayersCloud(), reply.players);
  assert.deepEqual(sent, [{ type: "volumio_ws/cloud_status" }]);
  reply = new Error("unknown_command");
  assert.equal(await adapter.fetchPlayersCloud(), null);
  reply = { nope: 1 };
  assert.equal(await adapter.fetchPlayersCloud(), null);
  assert.equal(await new HAAdapter().fetchPlayersCloud(), null);
});
