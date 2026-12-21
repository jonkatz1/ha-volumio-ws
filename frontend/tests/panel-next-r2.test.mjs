// Panel next round 2: HA account links only to LitGUI sites (F1), IPv6 player links (F2), picker
// keys kept out of the playback shortcuts (F3), claim labels (F5), the cloud card for HA admins
// only (B3). Run: node --test frontend/tests
import { test } from "node:test";
import assert from "node:assert/strict";
import "../src/volumio-panel.js";
import * as labels from "../src/utils/cloud-labels.js";
import { A, B, C, bare } from "./helpers/fake-hass.mjs";

const Panel = customElements.get("volumio-panel");
const TopBar = customElements.get("volumio-top-bar");
const Settings = customElements.get("volumio-settings-panel");

function flatten(v) {
  if (v == null || v === false || typeof v === "function") return "";
  if (Array.isArray(v)) return v.map(flatten).join("");
  if (v.strings && v.values) {
    return v.strings.reduce((out, s, i) => out + s + (i < v.values.length ? flatten(v.values[i]) : ""), "");
  }
  return typeof v === "object" ? "" : String(v);
}

const card = (players) => flatten(bare(Settings, { haCloud: players })._renderHaCloud());
const row = (status, host = "10.0.0.1") => card([{ id: "a", name: "Office", host, result: { ok: true, status } }]);
const RUNNING = { state: "running", detail: "tunnel healthy", name: "Office", apiBase: "https://preview.litgui.com" };

// ── F1: HA account links ───────────────────────────────────────────

test("F1: HA Manage account only for https://litgui.com and https://preview.litgui.com", () => {
  for (const apiBase of ["https://litgui.com", "https://preview.litgui.com", "https://PREVIEW.litgui.com/"]) {
    const out = row({ ...RUNNING, apiBase });
    assert.match(out, /class="btn ghost account-link" href=https:\/\/(preview\.)?litgui\.com\/dashboard/, apiBase);
    assert.doesNotMatch(out, /not a LitGUI site/, apiBase);
  }
});

test("F1: a hostile https origin in HA shows the host as text, no link", () => {
  for (const apiBase of ["https://litgui-account.example", "https://litgui.com.evil.example", "https://evil.litgui.com", "https://litgui.com:8443"]) {
    const out = row({ ...RUNNING, apiBase });
    assert.doesNotMatch(out, /Manage account|account-link|\/dashboard/, apiBase);
    assert.match(out, new RegExp(`LitGUI account: ${new URL(apiBase).host.replace(/\./g, "\\.")} \\(not a LitGUI site\\)`), apiBase);
  }
});

// ── F2: IPv6 player links ──────────────────────────────────────────

test("F2: Open player settings for the IPv6 forms HA stores, with exactly one pair of brackets", () => {
  assert.match(row(RUNNING, "[fd00::26]"), /href=http:\/\/\[fd00::26\]:7777\/ target=/);
  assert.equal(labels.playerPageUrl("[fd00::26]"), "http://[fd00::26]:7777/");
  assert.equal(labels.playerPageUrl("fd00::26"), "http://[fd00::26]:7777/");
  assert.equal(labels.playerPageUrl("[FD00:0:0:0:0:0:0:26]"), "http://[fd00::26]:7777/");
  assert.equal(labels.playerPageUrl("192.168.1.26"), "http://192.168.1.26:7777/");
  assert.equal(labels.playerPageUrl("Volumio.Local"), "http://volumio.local:7777/");
  for (const host of [
    "[[fd00::26]]", "[fd00::26]:7777", "fe80::1%eth0", "[192.168.1.26]", "fd00::zz",
    "http://volumio", "volumio:3000", "volumio/x", "u@volumio", "volumio?x", "volumio#x", "volu mio",
    "192.168.1", "10.0.0.256", "-volumio", "volumio.",
  ]) {
    assert.equal(labels.playerPageUrl(host), null, host);
  }
});

// ── F5: claim labels ───────────────────────────────────────────────

test("F5: a claim awaiting the server reads Pairing…, never Not paired", () => {
  for (const detail of ["code received", "confirming pairing with server", "local storage error -- retrying", "server busy -- retrying"]) {
    const status = { state: "claiming", detail };
    assert.equal(labels.cloudSummary(status), "Pairing…", detail);
    assert.doesNotMatch(row(status), /Not paired/, detail);
  }
});

test("F5: a claim the server confirmed that is finishing reads Paired · finishing setup", () => {
  for (const detail of ["finishing pairing", "local storage error -- finishing pairing"]) {
    const status = { state: "claiming", detail };
    assert.equal(labels.cloudPairingLabel(status), "Paired", detail);
    assert.match(row(status), /cloud-state">Paired · finishing setup</, detail);
  }
  assert.equal(labels.cloudSummary({ state: "idle", detail: "waiting for pairing code" }), "Not paired");
  assert.equal(labels.cloudSummary(RUNNING), 'Paired · Connected as "Office"');
});

// ── F3: picker keys ────────────────────────────────────────────────

function pickerRig({ open = true } = {}) {
  const focused = [];
  const el = (cls, id) => ({
    cls,
    dataset: { id },
    tagName: "BUTTON",
    focus() { focused.push(id || cls); },
    getBoundingClientRect: () => ({ bottom: 48 }),
    getAttribute: (n) => (n === "aria-selected" ? String(id === "a") : null),
    closest(sel) { return sel === `.${cls}` ? this : null; },
  });
  const toggle = el("device-toggle");
  const options = ["a", "b", "c"].map((id) => el("device-menu-item", id));
  const sent = [];
  const bar = bare(TopBar, {
    devices: [A, B, C].map((d) => ({ ...d, available: true })),
    activeDeviceId: "a",
    _deviceMenuOpen: open,
    _menuMaxHeight: 0,
    updateComplete: Promise.resolve(),
    shadowRoot: {
      querySelector: (sel) => (sel === ".device-toggle" ? toggle : null),
      querySelectorAll: (sel) => (sel === ".device-menu-item" && bar._deviceMenuOpen ? options : []),
    },
    dispatchEvent: (ev) => sent.push(ev.detail.config_entry_id),
  });
  return { bar, toggle, options, sent, focused };
}

function key(k, target) {
  return {
    key: k,
    target,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    composedPath: () => [target],
  };
}

function playingPanel() {
  const commands = [];
  const p = bare(Panel, {
    isConnected: true,
    _adapter: { getState: () => ({ state: "playing", position: 30, volume: 40 }) },
    _onCommand: (e) => commands.push(e.detail.command),
  });
  return { p, commands };
}

const settle = () => new Promise((r) => setImmediate(r));

test("F3: Space on an option selects it and doesn't toggle playback", async () => {
  const { bar, options, sent, focused } = pickerRig();
  const { p, commands } = playingPanel();
  const ev = key(" ", options[1]);
  bar._onPickerKeydown(ev); // the picker's listener runs first...
  p._onKeyDown(ev); // ...then the same event reaches the panel's window listener
  assert.deepEqual(sent, ["b"]);
  assert.equal(bar._deviceMenuOpen, false);
  assert.deepEqual(commands, []);
  await settle();
  assert.deepEqual(focused, ["device-toggle"]); // focus back on the button

  // Control: Space anywhere else is still play/pause.
  const elsewhere = key(" ", { tagName: "DIV", closest: () => null });
  bar._onPickerKeydown(elsewhere);
  p._onKeyDown(elsewhere);
  assert.deepEqual(commands, ["play_pause"]);
});

test("F3: Space/Enter on the button toggle the menu, not playback; arrows open it on the active player", async () => {
  globalThis.window ??= {};
  globalThis.window.innerHeight ??= 800;
  const { bar, toggle, focused } = pickerRig({ open: false });
  const { p, commands } = playingPanel();
  for (const k of [" ", "Enter"]) {
    const ev = key(k, toggle);
    bar._onPickerKeydown(ev);
    p._onKeyDown(ev);
    assert.equal(bar._deviceMenuOpen, true, k);
    bar._deviceMenuOpen = false;
  }
  const down = key("ArrowDown", toggle);
  bar._onPickerKeydown(down);
  p._onKeyDown(down);
  assert.equal(bar._deviceMenuOpen, true);
  await settle();
  assert.deepEqual(focused.at(-1), "a");
  assert.deepEqual(commands, []); // no play/pause, no volume
});

test("F3: arrows, Home and End move between players; Escape closes and refocuses the button", async () => {
  const { bar, options, focused } = pickerRig();
  const { p, commands } = playingPanel();
  const press = (k, target) => {
    const ev = key(k, target);
    bar._onPickerKeydown(ev);
    p._onKeyDown(ev);
    return ev;
  };
  press("ArrowDown", options[0]);
  press("ArrowDown", options[2]); // wraps to the first
  press("ArrowUp", options[0]); // wraps to the last
  press("Home", options[1]);
  press("End", options[1]);
  assert.deepEqual(focused, ["b", "a", "c", "a", "c"]);
  assert.equal(press("Escape", options[2]).defaultPrevented, true);
  assert.equal(bar._deviceMenuOpen, false);
  await settle();
  assert.equal(focused.at(-1), "device-toggle");
  assert.deepEqual(commands, []);
});

// ── B3: the card is for HA admins ──────────────────────────────────

function haPanel(isAdmin) {
  const calls = [];
  const p = bare(Panel, {
    _mode: "ha",
    hass: { user: { is_admin: isAdmin } },
    _activeView: "settings",
    _cloudPollTimer: null,
    _devices: [{ ...A, host: "10.0.0.1" }],
    _haCloud: undefined,
    _haCloudSeq: 0,
    _settingClickAction: "play_now",
    _settingQueueThumbnails: true,
    _settingBrowseViewMode: "grid",
    _cloudStatus: null,
    _cloudPairPending: false,
    _cloudPairError: "",
    _adapter: {
      getVolumioUrl: () => "",
      entityId: null,
      fetchPlayersCloud: async () => { calls.push("cloud_status"); return []; },
    },
  });
  return { p, calls };
}

const haCloudArg = (p) => {
  const tr = p._renderSettings();
  return tr.values[tr.strings.findIndex((s) => s.endsWith(".haCloud="))];
};

test("B3: a non-admin HA user gets no LitGUI Cloud section and never sends cloud_status", () => {
  const { p, calls } = haPanel(false);
  p._syncCloudPolling();
  assert.equal(p._cloudPollTimer, null);
  assert.deepEqual(calls, []);
  assert.equal(haCloudArg(p), null);
  assert.equal(flatten(bare(Settings, { haCloud: null })._renderHaCloud()), "");
});

test("B3: an HA admin gets the section and the poll", () => {
  const { p, calls } = haPanel(true);
  p._syncCloudPolling();
  try {
    assert.notEqual(p._cloudPollTimer, null);
    assert.deepEqual(calls, ["cloud_status"]);
    assert.deepEqual(haCloudArg(p).map((x) => x.id), ["a"]);
  } finally {
    clearInterval(p._cloudPollTimer);
  }
});
