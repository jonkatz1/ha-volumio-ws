// P9-A: the panel in the phone app's mode (`app` attribute): the phone's back button, pages that
// arrive from behind the cache, and what stays HA's (art through the HA proxy).
// Run: npm test   (in frontend/)
import { test } from "node:test";
import assert from "node:assert/strict";
import "../src/volumio-panel.js";
import { bare } from "./helpers/fake-hass.mjs";

const Panel = customElements.get("volumio-panel");

function panel(fields = {}) {
  const adapter = { offline: false, getState: () => ({ state: "playing", uri: "u1" }), call: async () => ({ response: {} }) };
  return bare(Panel, {
    _mode: "app", _adapter: adapter, _isMobile: true, _activeView: "now-playing", _ctxOpen: false, _showNavFlyout: false, _showQueue: false,
    _searchTrail: [], _searchQuery: "", _browseStack: [], _browseItems: [], _browseContext: null, _playlistDetailContext: null, _playlistItems: [],
    _browseSources: [], _searchResults: undefined, _activeSourceUri: "", _activeDeviceId: "", _toastMessage: "", _toastOpen: false, _toastUndo: null, ...fields,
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

test("album art goes through the HA proxy in HA only", () => {
  assert.equal(panel({ _mode: "ha", _activeDeviceId: "entry" })._artEntryId, "entry");
  assert.equal(panel({ _mode: "app", _activeDeviceId: "uuid" })._artEntryId, "");
});
