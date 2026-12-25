// P9-A: the panel in the phone app's mode (`app` attribute): the phone's back button, pages that
// arrive from behind the cache, and what stays HA's (art through the HA proxy).
// Run: npm test   (in frontend/)
import { test } from "node:test";
import assert from "node:assert/strict";
import "../src/volumio-panel.js";
import { appHistoryKey } from "../src/utils/storage-utils.js";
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
  const app = bare(customElements.get("litgui-app"), { _note: "", _players: [{ id: "a", address: "192.168.1.20" }], litnet: { async removePlayer() {} }, cache: { async clearPlayer() {} } });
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

// ── Remote access (P9-C) ────────────────────────────────────

function app(fields) {
  const calls = [];
  const litnet = Object.fromEntries(["stopDiscovery", "startDiscovery", "link"].map((m) => [m, async () => { calls.push(m); }]));
  litnet.onPlayers = (cb) => { litnet.tell = cb; };
  const el = bare(customElements.get("litgui-app"), { litnet, cache: { last: async () => null }, _players: [], _player: null, _vpn: false, _last: new Map(), _note: "", _addError: "", ...fields });
  return { el, litnet, calls };
}

test("a linked player opened before its own id was known stays the open one when it is", () => {
  storage.reset();
  const { el, litnet } = app();
  const made = { id: "cloud-1", was: "cloud-1", plugin: "current", name: "Cabin", remote: { state: "ok" } };
  el._start();
  litnet.tell([made]);
  el._open("cloud-1");
  litnet.tell([{ ...made, id: "uuid-9" }]);
  assert.equal(el._player.playerId, "uuid-9");
  assert.equal(storage.map.get("litgui-app-player"), "cloud-1", "remembered by its link");
  // And after a restart that remembers the made-up one.
  storage.map.set("litgui-app-player", "cloud-1");
  const again = app();
  again.el._start();
  again.litnet.tell([{ ...made, id: "uuid-9" }]);
  assert.equal(again.el._player.playerId, "uuid-9");
});

test("another player that takes the open one's id is not opened in its place", () => {
  storage.reset();
  const { el, litnet } = app();
  const row = (id, was) => ({ id, was, plugin: "current", name: was, address: "", remote: { state: "ok" } });
  el._start();
  litnet.tell([row("uuid-1", "cloud-1"), row("uuid-2", "cloud-2")]);
  el._open("uuid-1");
  litnet.tell([row("uuid-3", "cloud-1"), row("uuid-1", "cloud-2")]);
  assert.equal(el._player.playerId, "uuid-3", "the same link");
  const again = app();
  again.el._start();
  again.litnet.tell([row("uuid-3", "cloud-1"), row("uuid-1", "cloud-2")]);
  assert.equal(again.el._player.playerId, "uuid-3");
  litnet.tell([row("uuid-3", "cloud-2")]);
  assert.equal(el._player, null);
});

test("two players with one id: what was opened stays open, in either order, also after a restart", () => {
  const link = { id: "uuid-1", was: "cloud-1", plugin: "current", name: "Cabin", address: "", remote: { state: "ok" } };
  const apart = { ...link, id: "cloud-1", remote: { state: "conflict" } };
  const other = { id: "uuid-1", plugin: "current", name: "Kitchen", address: "192.168.1.20", home: true };
  const open = () => [el._player?.playerId, el._player?.anchor];
  let el, litnet;
  const start = (players) => {
    ({ el, litnet } = app());
    el._start();
    litnet.tell(players);
  };
  // Opened through the link; then the other one is found at home.
  storage.reset();
  start([link]);
  el._open("uuid-1");
  litnet.tell([other, apart]);
  assert.deepEqual(open(), ["cloud-1", "cloud-1"], "its own row, which says why it can't be opened");
  start([other, apart]);
  assert.deepEqual(open(), ["cloud-1", "cloud-1"]);
  litnet.tell([link]);
  assert.deepEqual(open(), ["uuid-1", "cloud-1"]);
  litnet.tell([other]);
  assert.deepEqual([el._player, el._players.length], [null, 1], "unlinked: the list, not the other one");

  // Opened at home; then the link comes, and the one at home goes.
  storage.reset();
  start([other]);
  el._open("uuid-1");
  litnet.tell([apart, other]);
  assert.deepEqual(open(), ["uuid-1", "uuid-1"]);
  start([apart, other]);
  assert.deepEqual(open(), ["uuid-1", "uuid-1"]);
  litnet.tell([link]);
  assert.equal(el._player, null, "the link's player was never opened");
  start([link]);
  assert.equal(el._player, null);

  // The same player, linked while it is open at home.
  storage.reset();
  start([other]);
  el._open("uuid-1");
  litnet.tell([{ ...other, was: "cloud-1", remote: { state: "ok" } }]);
  assert.deepEqual(open(), ["uuid-1", "uuid-1"]);
  start([{ ...other, was: "cloud-1", remote: { state: "ok" } }]);
  assert.deepEqual(open(), ["uuid-1", "uuid-1"], "after a restart too");
  assert.equal(storage.map.get("litgui-app-player"), "uuid-1");
});

test("unlinking the open player leads to the list, which says what is left to do", async () => {
  storage.reset();
  const linked = { id: "uuid-1", was: "cloud-1", plugin: "current", name: "Cabin", address: "", remote: { state: "ok" } };
  const { el, litnet, calls } = app();
  el._start();
  for (const [done, note] of [[{ unlinked: false }, /couldn't be told/], [{ unlinked: null, linkedAgain: true }, /linked again.*still linked/]]) for (const toldFirst of [true, false]) {
    litnet.tell([linked]);
    el._open("uuid-1");
    calls.length = 0;
    const said = () => el._onUnlink({ detail: { result: Promise.resolve(done) } });
    if (toldFirst) await said();
    litnet.tell([]);
    if (!toldFirst) await said();
    assert.deepEqual([el._player, calls], [null, ["startDiscovery"]]);
    assert.match(el._note, note, "the panel that would say so is gone");
  }
});

test("offline because the link was refused: the bar says why, and Re-link leads to the player list", async () => {
  const p = panel();
  Object.assign(p._adapter, { offline: true, lastSeen: 0, remoteProblem: "Remote access was removed for this phone.", needsRelink: true });
  assert.match(spell(p._renderAppBar()), /Player offline.*Remote access was removed for this phone\..*Re-link/);
  p._adapter.needsRelink = false;
  assert.doesNotMatch(spell(p._renderAppBar()), /Re-link/);
  assert.equal(p._tapFailedText("not_delivered"), "Remote access was removed for this phone.");
  const { el, calls } = app({ _player: { playerId: "a" } });
  await el._onLink();
  assert.deepEqual([el._player, calls], [null, ["startDiscovery", "link"]]);
});

test("removing a linked player: said so when LitGUI couldn't be told", async () => {
  const { el, litnet } = app({ _players: [{ id: "a", was: "cloud-1", address: "", remote: { state: "ok" } }, { id: "b", was: "cloud-2", address: "192.168.1.20", remote: { state: "ok" } }] });
  el.cache.clearPlayer = async () => {};
  const asked = [];
  litnet.removePlayer = async (id) => { asked.push(["removePlayer", id]); };
  await el._onRemove({ detail: { id: "b" } });
  assert.deepEqual(asked, [["removePlayer", "b"]], "its link stays");
  for (const [unlinked, note] of [[false, /LitGUI couldn't be told/], [true, /^$/], [null, /^$/]]) {
    litnet.unlink = async (id) => { asked.push(["unlink", id]); return { unlinked }; };
    await el._onRemove({ detail: { id: "a" } });
    assert.match(el._note, note);
  }
  assert.deepEqual(asked.pop(), ["unlink", "cloud-1"], "the link, not the id the player gives itself");
  const Players = customElements.get("litgui-app-players");
  const list = (confirm) => spell(bare(Players, { players: el._players, last: new Map(), _confirm: confirm }).render());
  assert.match(list("a"), />Unlink</);
  assert.match(list("b"), />Remove</);
  storage.map.set("litgui-app-player", "a");
  litnet.unlink = async () => { throw new Error("storage"); };
  await el._onRemove({ detail: { id: "a" } });
  assert.match(el._note, /couldn't store the change/);
  assert.equal(storage.map.get("litgui-app-player"), "a", "nothing was removed");
});

test("removing a player that was linked again meanwhile forgets nothing of it", async () => {
  storage.reset();
  const { el, litnet } = app({ _players: [{ id: "a", was: "cloud-1", address: "", remote: { state: "ok" } }] });
  const cleared = [];
  el.cache.clearPlayer = async (id) => { cleared.push(id); };
  const kept = { "litgui-app-player": "cloud-1", [appHistoryKey("a")]: "[1]" };
  for (const [k, v] of Object.entries(kept)) storage.map.set(k, v);
  litnet.unlink = async () => ({ unlinked: null, linkedAgain: true });
  await el._onRemove({ detail: { id: "a" } });
  assert.match(el._note, /still linked/);
  assert.deepEqual([Object.fromEntries(storage.map), cleared], [kept, []]);
  litnet.unlink = async () => ({ unlinked: true });
  await el._onRemove({ detail: { id: "a" } });
  assert.deepEqual([storage.map.size, cleared], [0, ["a"]]);
});

test("the remote access card: every state in words, no prices, no way to buy", async () => {
  const Remote = customElements.get("litgui-app-remote");
  const card = (players, progress = { phase: "idle" }) => spell(bare(Remote, { player: "", _players: players, _progress: progress, _confirm: "", _note: "", _over: false }).render());
  const linked = (state, ends = null) => [{ id: "a", name: "Office", remote: { state, ends } }];
  const shown = {
    none: card([{ id: "a", name: "Office" }]),
    ok: card(linked("ok")),
    ends: card(linked("ok", Date.UTC(2027, 10, 20))),
    ...Object.fromEntries(["inactive", "old_app", "removed", "broken", "locked", "conflict"].map((s) => [s, card(linked(s))])),
    ...Object.fromEntries(["waiting", "working"].map((phase) => [phase, card([], { phase })])),
    done: card(linked("ok"), { phase: "done", players: ["Office"] }),
    ...Object.fromEntries(["code_shape", "code_invalid", "not_started", "busy", "players_changed", "inactive", "too_many", "offline", "no_answer", "no_link", "unavailable", "unexpected", "storage", "not_saved", "not_cancelled", "no_browser"]
      .map((error) => [`failed: ${error}`, card([], { phase: "failed", error, retry: ["busy", "too_many", "offline", "no_answer", "not_saved"].includes(error) })])),
  };
  assert.doesNotMatch(shown.none, /Unlink/);
  assert.match(shown.none, />Link this phone</);
  assert.match(shown.ok, /Office.*Linked to this phone.*Unlink/s);
  assert.match(shown.ends, /Re-link remote access for Office before .*Nov/);
  assert.match(shown.inactive, /Remote access isn't active for this account\. Home-network control still works\./);
  assert.doesNotMatch(shown.inactive, />Re-link</);
  for (const s of ["removed", "broken", "locked"]) assert.match(shown[s], />Re-link</, s);
  assert.match(shown.waiting, />Enter code<.*>Cancel</s);
  assert.match(shown["failed: busy"], />Try again<.*>Start again</s);
  for (const e of ["no_answer", "no_link", "unexpected"]) assert.match(shown[`failed: ${e}`], /dashboard/, "the server may have linked it");
  assert.match(card(linked("ok"), { phase: "done", players: ["Office"], oldPhone: true }), /Linked: Office.*Remove the old one on your LitGUI dashboard.*>Got it</s);
  assert.match(shown["failed: not_saved"], />Try again</);
  assert.match(shown["failed: not_cancelled"], />Cancel</);
  assert.match(shown["failed: code_shape"], /8 letters and digits.*>Enter code</s);
  assert.equal(new Set(Object.values(shown)).size, Object.keys(shown).length, "each has its own words");
  for (const [name, text] of Object.entries(shown)) {
    assert.doesNotMatch(text, /href|https?:|\$|€|price|plan\b|subscri|upgrade|\bbuy|purchas|\bpay|billing/i, name);
  }
});

test("a key store fault that stays: forgetting the links is offered, asked again, and says what is left to do", async () => {
  const calls = [];
  let done = true;
  const litnet = { startOver: async () => { calls.push("startOver"); return { done }; }, link: async () => { calls.push("link"); } };
  const el = bare(customElements.get("litgui-app-remote"), { player: "", _players: [], _confirm: "", _note: "", _over: false, litnet, _progress: { phase: "failed", error: "storage" } });
  assert.doesNotMatch(spell(el.render()), /Forget links/);
  el._progress = { phase: "failed", error: "storage", startOver: true };
  assert.match(spell(el.render()), />Start again<.*>Forget links…</s);
  await el._onButton("over");
  assert.match(spell(el.render()), /remove this phone on your LitGUI dashboard as well.*>Forget links<.*>Keep them</s);
  await el._onButton("keep");
  assert.deepEqual(calls, []);
  assert.match(spell(el.render()), />Forget links…</);
  await el._onButton("over");
  await el._onButton("forget");
  assert.deepEqual(calls, ["startOver"]);
  assert.match(el._note, /Remove this phone on your LitGUI dashboard, then link it again/);
  done = false;
  await el._onButton("forget");
  assert.equal(el._note, "");
});

test("unlink asks once more, then says when LitGUI couldn't be told", async () => {
  const asked = [];
  const el = bare(customElements.get("litgui-app-remote"), { _confirm: "", _note: "", dispatchEvent: () => {}, litnet: { unlink: async (id) => { asked.push(id); return { unlinked: false }; } } });
  // The button: its click, then its blur.
  const press = () => el._renderPlayer({ id: "a", was: "cloud-1", name: "Office", remote: { state: "ok" } }).values.filter((v) => typeof v === "function").at(-2)();
  await press();
  assert.deepEqual(asked, []);
  await press();
  assert.deepEqual(asked, ["cloud-1"], "the link, not the id the player gives itself");
  assert.match(el._note, /couldn't be told/);
  el.litnet.unlink = async () => ({ unlinked: null, linkedAgain: true });
  await press();
  await press();
  assert.match(el._note, /still linked/);
  assert.doesNotMatch(el._note, /dropped/);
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

test("another player picked in the panel is opened by its own link", () => {
  storage.reset();
  const { el, litnet } = app();
  const row = (id, was, address = "") => ({ id, was, address, plugin: "current", online: true, name: "Office", remote: { state: "ok" } });
  el._start();
  litnet.tell([row("uuid-1", "cloud-1"), row("uuid-2", "cloud-2"), { ...row("uuid-3", undefined, "192.168.1.20"), remote: undefined }]);
  el._open("uuid-1");
  for (const [id, anchor] of [["uuid-2", "cloud-2"], ["uuid-3", "uuid-3"], ["uuid-1", "cloud-1"]]) {
    el._onOpen({ detail: { id } });
    assert.deepEqual([el._player.playerId, el._player.anchor], [id, anchor]);
  }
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
  const el = bare(customElements.get("litgui-app-players"), { players: [p("b"), p("uuid-c", { was: "cloud-c" })], last: new Map(), _confirm: "" });
  let list = null;
  const walk = (v) => { if (repeated(v)) list ||= v; else if (Array.isArray(v)) v.forEach(walk); else if (v?.strings) v.values.forEach(walk); };
  walk(el.render());
  assert.deepEqual(list.values[0].map(list.values[1]), ["b", "cloud-c"]);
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
