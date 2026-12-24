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

async function connected() {
  globalThis.WebSocket = FakeSocket;
  const adapter = new VolumioAdapter();
  const connecting = adapter.connect({ host: "player" });
  const socket = FakeSocket.last;
  for (const data of ['0{"sid":"s","pingInterval":25000,"pingTimeout":5000}', "40"]) socket.listeners.message({ data });
  await connecting;
  socket.receive("pushMyCollectionStats", { songs: 1 });
  return { adapter, socket };
}

function timed(name, fn) {
  test(name, async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    try {
      await fn();
    } finally {
      mock.timers.reset();
      globalThis.WebSocket = RealWebSocket;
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

timed("browse: a Volumio that doesn't return the ref", async () => {
  const { adapter, socket } = await connected();
  const call = adapter.call("browse", { uri: "a" });
  await tick();
  socket.receive("pushBrowseLibrary", page("a"));
  assert.equal(first(await call), "a");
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

timed("search: given up after 60 s, the socket is replaced, and the next search works", async () => {
  const { adapter, socket } = await connected();
  const a = adapter.call("search", { query: "a" });
  await tick();
  mock.timers.tick(60000);
  assert.equal((await a).missed, true);
  const next = FakeSocket.last;
  assert.notEqual(next, socket);
  next.listeners.message({ data: "40" });
  next.receive("pushMyCollectionStats", { songs: 1 });
  const b = adapter.call("search", { query: "b" });
  await tick();
  next.receive("pushBrowseLibrary", found("b"));
  assert.equal(first(await b), "b");
  await adapter.disconnect();
});

timed("connection lost: open requests end, and don't hold up the next ones", async () => {
  const { adapter, socket } = await connected();
  const open = [adapter.call("search", { query: "a" }), adapter.call("browse", { uri: "a" })];
  await tick();
  socket.readyState = 3;
  socket.listeners.close({ code: 1006 });
  mock.timers.tick(5000);
  FakeSocket.last.listeners.message({ data: "40" });
  assert.deepEqual((await Promise.all(open)).map((r) => r.missed), [true, true]);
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
    call: (service, data) => new Promise((resolve) => p.asked.push({ service, ...data, answer: (r) => resolve(r) })),
  };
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

timed("panel: the heart isn't cleared when the player doesn't answer", async () => {
  const p = panel();
  p._isFavorite = true;
  p._checkFavorite();
  p.asked[0].answer({ response: { items: [] }, missed: true });
  await tick();
  assert.equal(p._isFavorite, true);
});
