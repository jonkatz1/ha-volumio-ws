// P9-A: the panel in the phone app's mode (`app` attribute): the phone's back button, pages that
// arrive from behind the cache, and what stays HA's (art through the HA proxy).
// Run: npm test   (in frontend/)
import { test } from "node:test";
import assert from "node:assert/strict";
import "../src/volumio-panel.js";
import "../src/app-panel.js";
import { bare, storage } from "./helpers/fake-hass.mjs";

/** The rows of a repeat(), rendered. */
const repeated = (v) => (v?.["_$litDirective$"] && Array.isArray(v.values[0]) ? v.values[0].map((x) => v.values[2](x)) : null);
/** A template's text. */
const spell = (v) => {
  const list = repeated(v) || (Array.isArray(v) ? v : null);
  if (list) return list.map(spell).join("");
  if (v?.strings) return v.strings.reduce((out, x, i) => out + x + spell(v.values[i]), "");
  return ["string", "number"].includes(typeof v) ? String(v) : "";
};

const Panel = customElements.get("volumio-panel");

function panel(fields = {}) {
  const adapter = { offline: false, getState: () => ({ state: "playing", uri: "u1" }), call: async () => ({ response: {} }) };
  return bare(Panel, {
    _mode: "app", _adapter: adapter, _isMobile: true, _activeView: "now-playing", _ctxOpen: false, _showNavFlyout: false, _showQueue: false,
    _searchTrail: [], _searchQuery: "", _browseStack: [], _browseItems: [], _browseContext: null, _playlistDetailContext: null, _playlistItems: [],
    _browseSources: [], _searchResults: undefined, _activeSourceUri: "", _activeDeviceId: "", _toastMessage: "", _toastOpen: false, _toastUndo: null, _listNotes: {}, _listAsks: {}, _playAsks: 0, ...fields,
  });
}

const page = (...items) => ({ navigation: { lists: [{ items }] } });

test("back closes what is open, then goes back through the views, then hands over", () => {
  const p = panel({ _activeView: "settings", _ctxOpen: true, _showNavFlyout: true, _showQueue: true });
  const left = () => [p._ctxOpen, p._showNavFlyout, p._showQueue, p._activeView];
  assert.equal(p.handleBack(), true);
  assert.deepEqual(left(), [false, true, true, "settings"]);
  assert.equal(p.handleBack(), true);
  assert.equal(p.handleBack(), true);
  assert.deepEqual(left(), [false, false, false, "settings"]);
  assert.equal(p.handleBack(), true);
  assert.equal(p._activeView, "now-playing");
  assert.equal(p.handleBack(), false);
});

test("back uses the panel's own trail first", () => {
  const p = panel({ _activeView: "browse", _browseStack: [{ uri: "albums://", title: "Albums" }] });
  assert.equal(p.handleBack(), true);
  assert.deepEqual([p._activeView, p._browseStack], ["browse", []]);
});

test("back closes the player picker, the mini player's popovers and the full-size art first", () => {
  const el = (tag, fields) => bare(customElements.get(tag), { updateComplete: Promise.resolve(), ...fields });
  const bar = el("volumio-top-bar", { _deviceMenuOpen: true });
  const mini = el("volumio-player-bar", { _miniVolOpen: false, _miniMenuOpen: true });
  const playing = el("volumio-now-playing", { _showLightbox: true });
  const p = panel({ shadowRoot: { querySelectorAll: () => [bar, mini, playing] } });
  const open = () => [bar._deviceMenuOpen, mini._miniMenuOpen, playing._showLightbox];
  assert.equal(p.handleBack(), true);
  assert.deepEqual(open(), [false, true, true]);
  assert.equal(p.handleBack(), true);
  assert.deepEqual(open(), [false, false, true]);
  assert.equal(p.handleBack(), true);
  assert.deepEqual(open(), [false, false, false]);
  assert.equal(p.handleBack(), false);
});

test("search results opened from Now Playing can be refreshed like any page", () => {
  const p = panel({ _activeView: "now-playing", _searchQuery: "blues" });
  assert.deepEqual(p._shownPage(), { service: "search", data: { query: "blues" } });
  p._applyPage({ service: "search", data: { query: "blues" }, response: page({ title: "X" }) });
  assert.deepEqual(p._searchResults, page({ title: "X" }));
  p._activeView = "album-detail"; // opened from the results
  p._browseContext = { uri: "albums://x" };
  assert.deepEqual(p._shownPage(), { service: "browse", data: { uri: "albums://x" } });
});

test("a refresh without an answer leaves the page as it is", async () => {
  const p = panel({ _activeView: "favorites", _favoritesItems: [{ uri: "f" }], _favoritesCache: [], _isFavorite: false });
  p._adapter.refreshPage = async () => ({ response: { items: [] }, missed: true });
  await p._reloadPage(p._shownPage(), true);
  assert.deepEqual(p._favoritesItems, [{ uri: "f" }]);
});

test("sources: the player's empty list clears the old ones, a missing answer doesn't", async () => {
  const old = [{ name: "Albums" }];
  const p = panel({ _browseSources: old });
  const page = { service: "get_browse_sources", data: {} };
  p._adapter.call = async () => ({ response: { sources: [] }, missed: true });
  await p._reloadPage(page);
  assert.equal(p._browseSources, old);
  p._adapter.call = async () => ({ response: { sources: [] } });
  await p._reloadPage(page);
  assert.deepEqual(p._browseSources, []);
});

test("offline: saving the queue as a playlist keeps saying why", async () => {
  const p = panel({ _queueSaveName: "Mix", _queueSaveOpen: true });
  p._adapter.call = async () => {
    p._showToast("Player offline"); // the adapter's onOfflineAction
    throw Object.assign(new Error("player offline"), { code: "offline" });
  };
  await p._onQueueSaveConfirm();
  assert.equal(p._toastMessage, "Player offline");
  p._adapter.call = async () => { throw new Error("other"); };
  await p._onQueueSaveConfirm();
  assert.equal(p._toastMessage, "Failed to save playlist");
});

test("a refreshed page is shown only while it is the one on screen", () => {
  const p = panel({ _activeView: "browse", _browseStack: [{ uri: "a" }, { uri: "b" }] });
  p._applyPage({ service: "browse", data: { uri: "a" }, response: page({ title: "A" }) });
  assert.deepEqual(p._browseItems, []);
  p._applyPage({ service: "browse", data: { uri: "b" }, response: page({ title: "B" }) });
  assert.deepEqual(p._browseItems, [{ title: "B" }]);
  p._applyPage({ service: "browse", data: { uri: "b" }, response: {} });
  assert.deepEqual(p._browseItems, [{ title: "B" }], "an empty answer (offline) replaces nothing");

  p._activeView = "playlists";
  p._applyPage({ service: "browse", data: { uri: "playlists" }, response: page({ title: "Evening" }) });
  assert.deepEqual([p._playlistItems, p._browseItems], [[{ title: "Evening" }], [{ title: "B" }]]);

  p._activeView = "browse";
  p._searchQuery = "new";
  p._applyPage({ service: "search", data: { query: "old" }, response: page({ title: "X" }) });
  assert.equal(p._searchResults, undefined);
});

test("an artist page keeps to albums, as its own loader does", () => {
  const p = panel({ _activeView: "artist-detail", _browseContext: { uri: "artist" } });
  p._applyPage({ service: "browse", data: { uri: "artist" }, response: page({ type: "folder", title: "Album" }, { type: "song", title: "Song" }) });
  assert.deepEqual(p._browseItems.map((i) => i.title), ["Album"]);
});

test("a tap refused by another player says so", () => {
  const p = panel();
  assert.equal(p._tapFailedText("not_delivered"), "Couldn't reach your player.");
  p._adapter.wrongPlayer = true;
  assert.equal(p._tapFailedText("not_delivered"), "This isn't the player you opened. Reconnecting.");
});

test("a plugin too old for taps: the app's own words, the other panels keep theirs", () => {
  assert.equal(panel()._tapFailedText("plugin_outdated"), "Update LitGUI on this player");
  for (const _mode of ["volumio", "cloud"]) {
    assert.equal(panel({ _mode })._tapFailedText("plugin_outdated"), "Update the LitGUI plugin on your player");
  }
});

test("offline: a control says so and is not sent; its seek bar is told", async () => {
  const sent = [];
  const p = panel();
  p._adapter.offline = true;
  p._adapter.seek = p._adapter.playPause = async () => sent.push("sent");
  let outcome;
  await p._onCommand({ detail: { command: "play_pause" } });
  await p._onCommand({ detail: { command: "seek", value: 5, onOutcome: (o) => { outcome = o; } } });
  assert.deepEqual([sent, p._toastMessage, outcome], [[], "Player offline", "failed"]);
});

test("the stock interface switch: not offered in the app, and never leaves its page", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const text = (v) => (v?.strings ? v.strings.reduce((s, x, i) => s + x + text(v.values[i]), "") : Array.isArray(v) ? v.map(text).join("") : typeof v === "string" ? v : "");
  const calls = [];
  const settings = (mode) => {
    const p = panel({ _mode: mode, _cloudStatus: null, _settingBrowseViewMode: "grid" });
    p._adapter = { ...p._adapter, getVolumioUrl: () => "", getActiveDevice: () => null, callMethod: async (...a) => calls.push(a) };
    const view = p._renderSettings();
    // What the template binds: standalone shows the switch (settings-panel.js).
    const at = view.strings.findIndex((s) => s.trimEnd().endsWith(".standalone="));
    const S = customElements.get("volumio-settings-panel");
    const el = bare(S, { standalone: view.values[at], app: mode === "app", aboutInfo: {}, cloudStatus: null, siteOrigin: "", haCloud: null, uiPort: "", clickAction: "", queueThumbnails: true, browseViewMode: "grid", cloudPairPending: false, cloudPairError: "", _pairDraft: { needsConfirmation: () => false, canSubmit: () => false, code: "" } });
    return [p, text(el.render())];
  };
  assert.match(settings("volumio")[1], /Switch active interface/);
  const [p, shown] = settings("app");
  assert.doesNotMatch(shown, /Switch active interface/);

  const left = [];
  const before = globalThis.window;
  globalThis.window = { location: { hostname: "localhost", set href(v) { left.push(v); } } };
  try {
    await p._onSetUi({ detail: { value: "classic" } });
    t.mock.timers.tick(5000);
  } finally {
    globalThis.window = before;
  }
  assert.deepEqual([calls, left], [[], []]);
});

test("album art goes through the HA proxy in HA only", () => {
  assert.equal(panel({ _mode: "ha", _activeDeviceId: "entry" })._artEntryId, "entry");
  assert.equal(panel({ _mode: "app", _activeDeviceId: "uuid" })._artEntryId, "");
});

test("history is the player's own and goes with it", async () => {
  storage.reset();
  const open = (playerId) => {
    const p = panel({ _history: [], appPlayer: { litnet: {}, playerId, cache: {} }, addEventListener() {}, removeEventListener() {} });
    p._adapter.connect = async () => {};
    p._connectApp();
    return p;
  };
  open("a")._recordHistory({ title: "Song of A", uri: "a-uri", state: "playing", source: "qobuz" });
  assert.deepEqual(open("b")._history, []);
  assert.deepEqual(open("a")._history.map((h) => h.uri), ["a-uri"]);

  open("b")._recordHistory({ title: "Song of B", uri: "b-uri", state: "playing", source: "qobuz" });
  const app = bare(customElements.get("litgui-app"), { litnet: { async removePlayer() {} }, cache: { async clearPlayer() {} } });
  await app._onRemove({ detail: { id: "a" } });
  assert.deepEqual([open("a")._history, open("b")._history.map((h) => h.uri)], [[], ["b-uri"]]);
});

test("a queue the app can't take says so instead of looking empty", () => {
  const text = (v) => (v?.strings ? v.strings.reduce((s, x, i) => s + x + text(v.values[i]), "") : Array.isArray(v) ? v.map(text).join("") : ["string", "number"].includes(typeof v) ? String(v) : "");
  const p = panel({ _queue: [], _queueSaveOpen: false, _queueConfirmClear: false });
  p._adapter.getVolumioUrl = () => "";
  assert.match(text(p._renderQueuePanel()), /0 tracks/);
  p._adapter.queueTooLarge = true;
  const shown = text(p._renderQueuePanel());
  assert.match(shown, /Queue too large to show/);
  assert.doesNotMatch(shown, /0 tracks|Queue is empty/);
});

test("a VPN that may keep the phone from the players is said, also while none is known", () => {
  const list = (fields) => spell(bare(customElements.get("litgui-app-players"), { players: [], last: new Map(), _confirm: "", ...fields }).render());
  assert.match(list({ vpn: true }), /Looking for players on this network….*A VPN is on and may block them/s);
  assert.doesNotMatch(list({ vpn: false }), /VPN/);
  assert.match(list({ vpn: true, players: [{ id: "a", name: "Office", address: "192.168.1.20", online: false, plugin: "current" }] }), /Offline\. A VPN is on/);
  assert.match(list({ addError: "no_player" }), /Something answered/);
  let tell;
  const el = bare(customElements.get("litgui-app"), { litnet: { onPlayers: (cb) => { tell = cb; }, startDiscovery() {} }, cache: {}, _players: [], _player: null, _vpn: false, _last: new Map(), _adding: false, _addError: "", _note: "" });
  el._start();
  tell([], true);
  assert.equal(spell(el.render()).length > 0 && el._vpn, true);
});

// ── The menu of players ─────────────────────────────────────

const TopBar = customElements.get("volumio-top-bar");
const menuBar = (fields) => {
  const sent = [];
  const bar = bare(TopBar, { devices: [], activeDeviceId: "a", allPlayers: true, _deviceMenuOpen: true, _menuTop: 0, _shownRows: [], shadowRoot: null, dispatchEvent: (e) => { sent.push([e.type, e.detail?.config_entry_id]); }, ...fields });
  return { bar, sent };
};
const office = { config_entry_id: "a", name: "Office", available: true, disabled: false, note: "" };

test("the player menu in the app: with one player too, and it ends with the way to the list", () => {
  const { bar, sent } = menuBar({ devices: [office], _deviceMenuOpen: false });
  assert.match(spell(bar._renderDeviceSelector()), /class="device-toggle"/);
  bar._setDeviceMenu(true);
  bar._setDeviceMenu(true);
  assert.deepEqual(sent, [["volumio-device-menu", undefined]], "the players are looked for when it opens");
  const items = spell(bar._renderDeviceSelector()).split('class="device-menu-item').slice(1);
  assert.equal(items.length, 2);
  assert.match(items[1], /^ all"[\s\S]*All players…/);
  bar._showAllPlayers();
  assert.equal(bar._deviceMenuOpen, false);
  assert.deepEqual(sent.at(-1), ["volumio-all-players", undefined]);
  // From the keyboard: the entry has no id.
  const e = { key: "Enter", preventDefault() {}, target: { dataset: {}, closest() { return this; } } };
  bar._onPickerKeydown(e);
  assert.equal(sent.at(-1)[0], "volumio-all-players");
});

test("the player menu in the app: a player that can't be opened is grey, says why and stays unpicked", () => {
  const devices = [office, { config_entry_id: "b", name: "Attic", available: false, disabled: true, note: "Offline since 10:05" }, { config_entry_id: "c", name: "Kitchen", available: true, disabled: false, note: "" }];
  const { bar, sent } = menuBar({ devices });
  const [, attic, kitchen] = spell(bar._renderDeviceSelector()).split('class="device-menu-item').slice(1);
  assert.match(attic, /aria-disabled=true[\s\S]*Attic, offline, Offline since 10:05[\s\S]*device-menu-note">Offline since 10:05</);
  assert.match(kitchen, /aria-disabled=false/);
  bar._selectDevice("b");
  assert.deepEqual([sent, bar._deviceMenuOpen], [[], true]);
  bar._selectDevice("c");
  assert.deepEqual([sent, bar._deviceMenuOpen], [[["volumio-device-change", "c"]], false]);
});

test("the player menu elsewhere is as it was: nothing to look for, no way to a list", () => {
  const { bar, sent } = menuBar({ devices: [office, { ...office, config_entry_id: "b" }], allPlayers: false, _deviceMenuOpen: false });
  bar._setDeviceMenu(true);
  assert.doesNotMatch(spell(bar._renderDeviceSelector()), /All players|device-menu-note/);
  assert.deepEqual(sent, []);
});

test("All players… leads to the list, as the settings' button does", () => {
  const p = panel();
  const sent = [];
  p.dispatchEvent = (e) => sent.push([e.type, e.composed]);
  p._onAllPlayers();
  assert.deepEqual(sent, [["litgui-app-players", true]]);
});

test("a list that changes between press and release: the button stays with its player", () => {
  const row = (id, name, x = {}) => ({ config_entry_id: id, name, available: true, disabled: false, note: "", ...x });
  const [a, b, c, d] = [row("a", "Office"), row("b", "Bedroom"), row("c", "Kitchen", { key: "cloud-c" }), row("d", "Attic")];
  const { bar, sent } = menuBar({ devices: [a, b, c] });
  /** The menu's buttons as repeat() keeps them: by key, each with what a click on it does. */
  const buttons = () => {
    let list = null;
    const walk = (v) => { if (repeated(v)) list ||= v; else if (Array.isArray(v)) v.forEach(walk); else if (v?.strings) v.values.forEach(walk); };
    walk(bar._renderDeviceSelector());
    const [rows, key, template] = list.values;
    return rows.map((r) => ({ key: key(r), text: spell(template(r)), click: template(r).values.find((v) => typeof v === "function") }));
  };
  const pressed = buttons();
  assert.deepEqual(pressed.map((x) => x.key), ["a", "b", "cloud-c"]);

  // One comes in above, one is gone, one has its own id now.
  bar.devices = [d, a, { ...c, config_entry_id: "uuid-c" }];
  const after = buttons();
  assert.deepEqual(after.map((x) => x.key), ["a", "b", "cloud-c", "d"], "nothing moves; the new one is last");
  assert.match(after[1].text, /aria-disabled=true[\s\S]*Bedroom[\s\S]*No longer on the list/);
  pressed[1].click();
  assert.deepEqual([sent, bar._deviceMenuOpen], [[], true], "it is gone: nothing opens");
  pressed[2].click();
  assert.deepEqual(sent, [["volumio-device-change", "uuid-c"]], "the player that was pressed, where it is now");

  // Not openable any more since the press.
  sent.length = 0;
  bar._setDeviceMenu(true);
  assert.deepEqual(buttons().map((x) => x.key), ["d", "a", "cloud-c"], "opened again: the list as it is");
  const [attic] = buttons();
  bar.devices = [{ ...d, available: false, disabled: true, note: "Offline" }, a];
  sent.length = 0;
  attic.click();
  assert.deepEqual([sent, bar._deviceMenuOpen], [[], true]);
  assert.match(buttons()[0].text, /Attic[\s\S]*Offline/);
});

test("the player list: its buttons stay with their player too", () => {
  const p = (id, x = {}) => ({ id, name: id, address: "", online: true, plugin: "current", ...x });
  const el = bare(customElements.get("litgui-app-players"), { players: [p("b"), p("uuid-c")], last: new Map(), _confirm: "" });
  let list = null;
  const walk = (v) => { if (repeated(v)) list ||= v; else if (Array.isArray(v)) v.forEach(walk); else if (v?.strings) v.values.forEach(walk); };
  walk(el.render());
  assert.deepEqual(list.values[0].map(list.values[1]), ["b", "uuid-c"]);
});

// ── A tap shows at once ─────────────────────────────────────

test("the bar shows what was tapped before the player does", () => {
  const Bar = customElements.get("volumio-player-bar");
  const bar = (fields) => bare(Bar, { playerState: "playing", wantedState: "", skipping: "", title: "", artist: "", albumArt: "", duration: 0, position: 0, volume: 30, muted: false, volumeEnabled: false, shuffle: false, repeat: "off", stale: false, staleText: "", quality: null, isFavorite: false, trackKey: "", mini: true, positionUpdatedAt: "", _displayPosition: 0, _miniVolOpen: false, _miniMenuOpen: false, ...fields });
  const icon = (b) => /icon="mdi:(play|pause)"/.exec(spell(b._renderMini()))[1];
  assert.deepEqual([icon(bar({})), icon(bar({ wantedState: "paused" })), icon(bar({ playerState: "paused", wantedState: "playing" }))], ["pause", "play", "pause"]);
  const working = (b) => spell(b._renderMini()).split("<button").filter((x) => /^\s+class="ctrl working"/.test(x)).map((x) => /aria-label="([^"]+)"/.exec(x)[1]);
  assert.deepEqual([working(bar({})), working(bar({ skipping: "next" })), working(bar({ skipping: "prev" }))], [[], ["Next track"], ["Previous track"]]);
});

test("both layouts tell their bar what was tapped", () => {
  for (const layout of ["_renderMobileLayout", "_renderDesktopLayout"]) {
    const p = panel({ _devices: [], _isFavorite: false, _tapFailures: 0, _navMode: "full", _queue: [], _breadcrumbs: [] });
    for (const name of Object.getOwnPropertyNames(Panel.prototype)) if (name.startsWith("_render") && name !== layout) p[name] = () => "";
    Object.assign(p._adapter, { wantedState: "paused", skipping: "next", getDevices: () => [] });
    const bar = spell(p[layout]()).split("<volumio-player-bar")[1].split(">")[0];
    assert.match(bar, /wanted-state="paused"[\s\S]*skipping="next"/, layout);
  }
});

test("any button flashes when the finger comes down, before anything else happens", async () => {
  const { showPresses, touchedAt } = await import("../src/utils/press-feedback.js");
  let press;
  const off = showPresses({ addEventListener: (_, fn) => { press = fn; }, removeEventListener: (_, fn) => { assert.equal(fn, press); press = null; } });
  const flashes = [];
  const button = (disabled) => ({ localName: "button", disabled, animate: (frames) => flashes.push(frames) });
  const at = performance.now() - 40;
  press({ timeStamp: at, composedPath: () => [{ localName: "litgui-icon" }, button(false), { localName: "volumio-player-bar" }] });
  press({ timeStamp: at, composedPath: () => [button(true)] });
  press({ timeStamp: at, composedPath: () => [{ localName: "div" }] });
  assert.equal(flashes.length, 1);
  assert.equal(touchedAt(), at);
  off();
  assert.equal(press, null);
});

test("a player that can't be reached: a tap says so in the app and on the web", async () => {
  for (const [mode, said] of [["cloud", ["Couldn't reach your player."]], ["ha", []]]) {
    const toasts = [];
    const p = panel({ _mode: mode });
    p._showToast = (t) => toasts.push(t);
    p._adapter.getState = () => ({ state: "unavailable" });
    await p._onCommand({ detail: { command: "next" } });
    assert.deepEqual(toasts, said, mode);
  }
});

// ── A list without an answer ────────────────────────────────

test("a list that got no answer says so, and shows as soon as it does come", async () => {
  const p = panel({ _activeView: "playlists", _playlistLoading: false });
  p._adapter.ready = true;
  p._adapter.call = async () => ({ response: {}, missed: true });
  await p._loadPlaylists();
  const text = () => spell(p._renderCenterContent(p._adapter.getState(), null, ""));
  p._adapter.getVolumioUrl = () => "";
  assert.match(text(), /No answer/);
  // The connection is back and the page is read again.
  p._applyPage({ service: "browse", data: { uri: "playlists" }, response: { navigation: { lists: [{ items: [{ title: "Evening" }] }] } } });
  assert.doesNotMatch(text(), /No answer/);
  assert.equal(p._playlistItems.length, 1);
});

test("a song that couldn't be sent: said so once, and offline in the bar's own words", async () => {
  const toasts = [];
  const p = panel();
  p._showToast = (t) => toasts.push(t);
  p._adapter.call = async () => ({ response: { success: false } });
  assert.equal(await p._playNow("replace_and_play", { uri: "a" }), false);
  p._adapter.call = async () => { throw Object.assign(new Error("player offline"), { code: "offline" }); };
  assert.equal(await p._playNow("replace_and_play", { uri: "a" }), false);
  assert.deepEqual(toasts, ["Failed to play"], "the adapter has said that the player is offline");
});
