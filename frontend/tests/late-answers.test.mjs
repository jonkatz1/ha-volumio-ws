// A slow browse or search: its answer is shown when it comes, never as another request's answer, and
// no answer is never an empty list.  node --test frontend/tests/late-answers.test.mjs
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { VolumioAdapter } from "../src/adapters/volumio-adapter.js";

const RealWebSocket = globalThis.WebSocket;
const page = (name, ref) => ({ navigation: { lists: [{ items: [{ uri: name }] }] }, ...(ref ? { ref } : {}) });
const found = (name) => ({ navigation: { isSearchResult: true, lists: [{ items: [{ uri: name }] }] } });
const first = (r) => r.response.navigation.lists[0].items[0].uri;
const tick = async () => { for (let i = 0; i < 20; i++) await null; };

/** Volumio as the adapter sees it. `stats`: its answer about MPD, undefined = none. */
class FakeSocket {
  static OPEN = 1;
  static last = null;
  constructor() {
    this.readyState = 1;
    this.sent = [];
    this.listeners = {};
    FakeSocket.last = this;
  }
  addEventListener(type, fn) { this.listeners[type] = fn; }
  close() { this.readyState = 3; }
  of(event) { return this.sent.filter((m) => m.startsWith("42")).map((m) => JSON.parse(m.slice(2))).filter((m) => m[0] === event).map((m) => m[1]); }
  receive(...event) { this.listeners.message({ data: `42${JSON.stringify(event)}` }); }
  send(m) { this.sent.push(m); }
}

/** What the page keeps between visits. */
const kept = new Map();
globalThis.localStorage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, String(v)), removeItem: (k) => kept.delete(k) };

/** `proven`: this player has shown that it returns the ref. */
async function connected(proven = true) {
  globalThis.WebSocket = FakeSocket;
  const adapter = new VolumioAdapter();
  const connecting = adapter.connect({ host: "player" });
  const socket = FakeSocket.last;
  for (const data of ['0{"sid":"s","pingInterval":25000,"pingTimeout":5000}', "40"]) socket.listeners.message({ data });
  await connecting;
  socket.receive("pushMyCollectionStats", { songs: 1 });
  if (proven) await prove(adapter, socket);
  return { adapter, socket };
}

/** The next connection, up to where lists may be asked for. */
async function reconnected(version) {
  const socket = FakeSocket.last;
  socket.listeners.message({ data: "40" });
  socket.receive("pushMyCollectionStats", { songs: 1 });
  if (version) socket.receive("pushSystemVersion", { systemversion: version });
  await tick();
  return socket;
}

function lose(socket) {
  socket.readyState = 3;
  socket.listeners.close({ code: 1006 });
  mock.timers.tick(5000);
}

async function prove(adapter, socket) {
  const call = adapter.call("browse", { uri: "first" });
  await tick();
  socket.receive("pushBrowseLibrary", page("first", socket.of("browseLibrary")[0].ref));
  await call;
  socket.sent.length = 0;
}

function timed(name, fn) {
  test(name, async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    try {
      await fn();
    } finally {
      mock.timers.reset();
      globalThis.WebSocket = RealWebSocket;
      kept.clear();
    }
  });
}

timed("browse: an answer after 32 s still counts, and answers can come in any order", async () => {
  const { adapter, socket } = await connected();
  const slow = adapter.call("browse", { uri: "slow" });
  await tick();
  mock.timers.tick(32000);
  const quick = adapter.call("browse", { uri: "quick" });
  await tick();
  const [a, b] = socket.of("browseLibrary");
  assert.deepEqual([a.uri, b.uri], ["slow", "quick"]);
  socket.receive("pushBrowseLibrary", page("quick", b.ref));
  assert.equal(first(await quick), "quick");
  socket.receive("pushBrowseLibrary", page("slow", a.ref));
  const answer = await slow;
  assert.equal(first(answer), "slow");
  assert.equal(answer.response.ref, undefined);
  await adapter.disconnect();
});

timed("browse: an answer after the request was given up goes to nobody", async () => {
  const { adapter, socket } = await connected();
  const slow = adapter.call("browse", { uri: "slow" });
  await tick();
  mock.timers.tick(60000);
  assert.equal((await slow).missed, true);
  const next = adapter.call("favorites_list");
  await tick();
  const [a, b] = socket.of("browseLibrary");
  socket.receive("pushBrowseLibrary", page("slow", a.ref));
  socket.receive("pushBrowseLibrary", page("next", b.ref));
  assert.deepEqual((await next).response.items, [{ uri: "next" }]);
  await adapter.disconnect();
});

const uris = (socket) => socket.of("browseLibrary").map((b) => b.uri);

timed("browse: a Volumio that doesn't return the ref gets one list request at a time, so no list is taken for another", async () => {
  const { adapter, socket } = await connected(false);
  const a = adapter.call("browse", { uri: "a" });
  const favourites = adapter.call("favorites_list");
  const b = adapter.call("browse", { uri: "b" });
  await tick();
  assert.deepEqual(uris(socket), ["a"]);
  socket.receive("pushBrowseLibrary", page("a"));
  await tick();
  assert.deepEqual(uris(socket), ["a", "favourites"]);
  socket.receive("pushBrowseLibrary", page("favourites"));
  await tick();
  socket.receive("pushBrowseLibrary", page("b"));
  assert.deepEqual([first(await a), (await favourites).response.items, first(await b)], ["a", [{ uri: "favourites" }], "b"]);
  await adapter.disconnect();
});

timed("browse: the first answer with a ref lets the others go together", async () => {
  const { adapter, socket } = await connected(false);
  const lists = ["a", "b", "c"].map((uri) => adapter.call("browse", { uri }));
  await tick();
  assert.deepEqual(uris(socket), ["a"]);
  socket.receive("pushBrowseLibrary", page("a", socket.of("browseLibrary")[0].ref));
  await tick();
  assert.deepEqual(uris(socket), ["a", "b", "c"]);
  const [, b, c] = socket.of("browseLibrary");
  socket.receive("pushBrowseLibrary", page("c", c.ref));
  socket.receive("pushBrowseLibrary", page("b", b.ref));
  assert.deepEqual((await Promise.all(lists)).map(first), ["a", "b", "c"]);
  await adapter.disconnect();
});

timed("browse: once a player has returned the ref, the list it sends after a removal is never taken for an answer: not on the next connection, nor after the page was opened again", async () => {
  const { adapter, socket } = await connected();
  socket.receive("pushSystemVersion", { systemversion: "4.119" });
  lose(socket);
  const check = async (a, s) => {
    await a.call("favorites_remove", { uri: "x" });
    const lists = [a.call("browse", { uri: "a" }), a.call("browse", { uri: "b" })];
    await tick();
    assert.deepEqual(uris(s), ["a", "b"], "nor do lists wait for each other");
    s.receive("pushBrowseLibrary", page("favourites left"));
    await tick();
    const [ra, rb] = s.of("browseLibrary");
    s.receive("pushBrowseLibrary", page("a", ra.ref));
    s.receive("pushBrowseLibrary", page("b", rb.ref));
    assert.deepEqual((await Promise.all(lists)).map(first), ["a", "b"]);
  };
  await check(adapter, await reconnected());
  assert.deepEqual([...kept.values()], ["4.119"], "also before the version is known again");
  await adapter.disconnect();

  const later = await connected(false);
  await check(later.adapter, later.socket);
  await later.adapter.disconnect();
});

timed("browse: another Volumio version on the player has to show it again", async () => {
  const { adapter, socket } = await connected();
  socket.receive("pushSystemVersion", { systemversion: "4.119" });
  lose(socket);
  const next = await reconnected("4.120");
  const lists = [adapter.call("browse", { uri: "a" }), adapter.call("browse", { uri: "b" })];
  await tick();
  assert.deepEqual(uris(next), ["a"]);
  next.receive("pushBrowseLibrary", page("a"));
  await tick();
  next.receive("pushBrowseLibrary", page("b"));
  assert.deepEqual((await Promise.all(lists)).map(first), ["a", "b"]);
  // Said only while a list is out that relied on it: that one is asked for again.
  await adapter.disconnect();
  assert.equal(kept.size, 0);
  kept.set("litgui-list-refs:player", "4.119");
  const { adapter: b, socket: s } = await connected(false);
  const list = b.call("browse", { uri: "c" });
  await tick();
  s.receive("pushSystemVersion", { systemversion: "4.120" });
  await tick();
  const fresh = await reconnected("4.120");
  assert.deepEqual(uris(fresh), ["c"]);
  fresh.receive("pushBrowseLibrary", page("c"));
  assert.equal(first(await list), "c");
  await b.disconnect();
});

timed("browse: a player that never returned the ref, after a removal: which list this is can't be known, so it is asked for on a new connection", async () => {
  for (const [service, data] of [["favorites_remove", { uri: "x" }], ["playlist_remove_track", { name: "p", uri: "x" }], ["playlist_delete", { name: "p" }]]) {
    const { adapter, socket } = await connected(false);
    await adapter.call(service, data);
    const a = adapter.call("browse", { uri: "a" });
    await tick();
    socket.receive("pushBrowseLibrary", page("what is left"));
    await tick();
    const next = FakeSocket.last;
    assert.notEqual(next, socket, service);
    await reconnected();
    assert.deepEqual(uris(next), ["a"]);
    next.receive("pushBrowseLibrary", page("a"));
    assert.equal(first(await a), "a");
    await adapter.disconnect();
  }
});

timed("browse: without a ref, a list given up takes its socket with it, and the one that waited goes out on the next", async () => {
  const { adapter, socket } = await connected(false);
  const slow = adapter.call("browse", { uri: "slow" });
  const favourites = adapter.call("favorites_list");
  await tick();
  mock.timers.tick(60000);
  assert.equal((await slow).missed, true);
  const next = FakeSocket.last;
  assert.notEqual(next, socket);
  await tick();
  next.listeners.message({ data: "40" });
  next.receive("pushMyCollectionStats", { songs: 1 });
  await tick();
  assert.deepEqual([uris(socket), uris(next)], [["slow"], ["favourites"]]);
  socket.receive("pushBrowseLibrary", page("slow, late"));
  next.receive("pushBrowseLibrary", page("favourites"));
  assert.deepEqual((await favourites).response.items, [{ uri: "favourites" }]);
  await adapter.disconnect();
});

timed("browse: a list nobody asked for is no answer once this Volumio has returned a ref", async () => {
  const { adapter, socket } = await connected();
  const a = adapter.call("browse", { uri: "a" });
  await tick();
  socket.receive("pushBrowseLibrary", page("a", socket.of("browseLibrary")[0].ref));
  await a;
  const b = adapter.call("browse", { uri: "b" });
  await tick();
  socket.receive("pushBrowseLibrary", page("favourites"));
  socket.receive("pushBrowseLibrary", page("b", socket.of("browseLibrary")[1].ref));
  assert.equal(first(await b), "b");
  await adapter.disconnect();
});

timed("browse: an error message that names no list ends none", async () => {
  const { adapter, socket } = await connected();
  const a = adapter.call("browse", { uri: "a" });
  await tick();
  socket.receive("pushToastMessage", { type: "error", title: "t" });
  socket.receive("pushBrowseLibrary", page("a", socket.of("browseLibrary")[0].ref));
  assert.equal(first(await a), "a");
  await adapter.disconnect();
});

timed("search: one is out at a time, and only the newest waits", async () => {
  const { adapter, socket } = await connected();
  const a = adapter.call("search", { query: "a" });
  await tick();
  mock.timers.tick(5000);
  const b = adapter.call("search", { query: "b" });
  const c = adapter.call("search", { query: "c" });
  await tick();
  assert.deepEqual(socket.of("search"), [{ value: "a" }]);
  socket.receive("pushBrowseLibrary", found("a"));
  assert.equal(first(await a), "a");
  assert.equal((await b).missed, true);
  await tick();
  assert.deepEqual(socket.of("search"), [{ value: "a" }, { value: "c" }]);
  socket.receive("pushBrowseLibrary", found("c"));
  assert.equal(first(await c), "c");
  await adapter.disconnect();
});

timed("search: given up after 60 s, the socket is replaced, and the search that waited goes out on it", async () => {
  const { adapter, socket } = await connected();
  const a = adapter.call("search", { query: "a" });
  await tick();
  const b = adapter.call("search", { query: "b" });
  mock.timers.tick(60000);
  assert.equal((await a).missed, true);
  const next = FakeSocket.last;
  assert.notEqual(next, socket);
  await tick();
  next.listeners.message({ data: "40" });
  next.receive("pushMyCollectionStats", { songs: 1 });
  await tick();
  next.receive("pushBrowseLibrary", found("b"));
  assert.equal(first(await b), "b");
  await adapter.disconnect();
});

timed("adapter closed: open and waiting requests end at once", async () => {
  const { adapter } = await connected();
  let ended = 0;
  for (const [service, data] of [["browse", { uri: "a" }], ["search", { query: "a" }], ["search", { query: "b" }]]) {
    adapter.call(service, data).then(() => { ended += 1; });
  }
  await tick();
  await adapter.disconnect();
  await tick();
  assert.equal(ended, 3);
});

timed("connection lost: open requests end at once, and don't hold up the next ones", async () => {
  const { adapter, socket } = await connected();
  const open = [adapter.call("search", { query: "a" }), adapter.call("browse", { uri: "a" })];
  let ended = 0;
  for (const call of open) call.then((r) => { ended += r.missed; });
  await tick();
  socket.readyState = 3;
  socket.listeners.close({ code: 1006 });
  await tick();
  assert.equal(ended, 2);
  mock.timers.tick(5000);
  FakeSocket.last.listeners.message({ data: "40" });
  FakeSocket.last.receive("pushMyCollectionStats", { songs: 1 });
  adapter.call("search", { query: "b" });
  await tick();
  assert.deepEqual(FakeSocket.last.of("search"), [{ value: "b" }]);
  await adapter.disconnect();
});

// ── The panel ─────────────────────────────────────────────

globalThis.window ??= { location: { hostname: "player", port: "7777", search: "" }, innerWidth: 1200, addEventListener() {}, removeEventListener() {} };
globalThis.document ??= { hidden: false, addEventListener() {}, removeEventListener() {}, createElement: () => ({}), createTreeWalker: () => ({}), createComment: () => ({}) };
globalThis.history ??= { pushState() {} };
await import("../src/volumio-panel.js");
const Panel = customElements.get("volumio-panel");

/** The panel with an adapter whose answers the test gives. */
function panel() {
  const p = new Panel();
  p.asked = [];
  p._adapter = {
    ready: true, getState: () => ({}), getVolumioUrl: () => "",
    call: (service, data) => new Promise((resolve) => p.asked.push({ ...data, service, answer: (r) => resolve(r) })),
  };
  p._fetchAlbumMetadata = p._fetchArtistMetadata = () => {}; // story, credits, biography: not lists
  p._activeView = "browse";
  p.shows = () => [p._shownListNote(), p._browseLoading, p._browseItems.map((i) => i.uri).join()];
  return p;
}

timed("panel: a slow list says so, then shows its answer", async () => {
  const p = panel();
  p._browseTo("a", "A");
  mock.timers.tick(9000);
  assert.deepEqual(p.shows(), ["", true, ""]);
  mock.timers.tick(1000);
  assert.deepEqual(p.shows(), ["working", true, ""]);
  p.asked[0].answer({ response: page("song") });
  await tick();
  assert.deepEqual(p.shows(), ["", false, "song"]);
});

timed("panel: no answer isn't an empty list", async () => {
  const p = panel();
  p._browseTo("a", "A");
  p.asked[0].answer({ response: {}, missed: true });
  await tick();
  assert.equal(p._shownListNote(), "missed");
  p._onSearch({ detail: { query: "abc" } });
  assert.equal(p._shownListNote(), "");
  p.asked[1].answer({ response: { results: [], missed: true } }); // as Home Assistant's service says it
  await tick();
  assert.equal(p._shownListNote(), "missed");
});

timed("panel: the same search again keeps its loading state until its own answer", async () => {
  const p = panel();
  p._onSearch({ detail: { query: "abc" } });
  p._onSearch({ detail: { query: "abc" } });
  p.asked[0].answer({ response: {}, missed: true }); // the newer one took its place
  await tick();
  assert.deepEqual([p._searchLoading, p._searchResults], [true, null]);
  p.asked[1].answer({ response: found("a") });
  await tick();
  assert.equal(p._searchLoading, false);
  assert.equal(p._searchResults.navigation.lists[0].items[0].uri, "a");
});

timed("panel: a song that couldn't be sent to play says so, one a newer choice replaced doesn't", async () => {
  const p = panel();
  p._onAlbumPlay({ detail: { uri: "a" } });
  p._onAlbumPlay({ detail: { uri: "b" } });
  p.asked[0].answer({ response: { success: false } });
  await tick();
  assert.ok(!p._toastMessage);
  p.asked[1].answer({ response: { success: false } });
  await tick();
  assert.equal(p._toastMessage, "Failed to play");
});

timed("panel: clearing the queue is one request, and says it is cleared only when it was sent", async () => {
  for (const [state, service, failed] of [
    [{ state: "playing", uri: "now" }, "replace_and_play", "Failed to play"],
    [{ state: "idle" }, "queue_clear", "Failed to clear queue"],
  ]) {
    for (const success of [true, false]) {
      const p = panel();
      p._refreshQueue = () => {};
      p._adapter.getState = () => state;
      p._onQueueClear();
      p.asked[0].answer({ response: { success } });
      await tick();
      assert.deepEqual(p.asked.map((a) => a.service), [service]);
      assert.equal(p._toastMessage, success ? "Queue cleared" : failed);
    }
  }
});

timed("panel: an answer to a list the user left isn't shown", async () => {
  const p = panel();
  p._browseTo("a", "A");
  p._browseTo("b", "B");
  p.asked[0].answer({ response: page("late") });
  await tick();
  assert.deepEqual(p.shows(), ["", true, ""]);
  p.asked[1].answer({ response: page("song") });
  await tick();
  assert.deepEqual(p.shows(), ["", false, "song"]);
});

timed("panel: a late album doesn't pull the user out of another view", async () => {
  const p = panel();
  p._browseTo("a", "A");
  p._activeView = "now-playing";
  p.asked[0].answer({ response: { navigation: { info: { type: "album", title: "T" }, lists: [{ items: [{ uri: "s", type: "song" }] }] } } });
  await tick();
  assert.equal(p._activeView, "now-playing");
});

const ALBUM = { response: { navigation: { info: { type: "album", title: "T" }, lists: [{ items: [{ uri: "s", type: "song" }] }] } } };

timed("panel: a late album doesn't open over a search or the sources", async () => {
  for (const leave of [(p) => { p._onSearch({ detail: { query: "abc" } }); }, (p) => { p._onBack(); }]) {
    const p = panel();
    p._browseTo("a", "A");
    leave(p);
    p.asked[0].answer(ALBUM);
    await tick();
    assert.equal(p._activeView, "browse");
  }
});

timed("panel: a folder still loading doesn't end up in an album or artist opened meanwhile", async () => {
  const p = panel();
  p._browseTo("a", "A");
  p._enterAlbumDetail({ title: "T", artist: "X", uri: "", service: "" }); // looks the album up first
  p.asked[0].answer({ response: page("folder") });
  await tick();
  assert.deepEqual(p.shows(), ["", true, ""]);
  const q = panel();
  q._browseTo("a", "A");
  q._enterArtistDetail({ artist: "X", uri: "globalUriArtist/X", service: "tidal" });
  q.asked[0].answer({ response: page("folder") });
  await tick();
  assert.deepEqual(q.shows(), ["", true, ""]);
});

timed("panel: without an answer the heart goes by the favourites known so far", async () => {
  const p = panel();
  p._favoritesCache = [{ uri: "liked" }];
  for (const [uri, liked] of [["liked", true], ["other", false]]) {
    p._adapter.getState = () => ({ uri });
    p._checkFavorite();
    p.asked.at(-1).answer({ response: { items: [] }, missed: true });
    await tick();
    assert.equal(p._isFavorite, liked);
  }
});
