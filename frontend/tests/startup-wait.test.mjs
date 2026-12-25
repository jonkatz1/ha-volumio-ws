// A request that makes Volumio look up songs waits until its MPD plugin has started; on a running
// player it doesn't.  node --test frontend/tests/startup-wait.test.mjs
//
// The last tests run Volumio's own files (tests/startup/volumio-standin.cjs) and are skipped without
// them: LITGUI_VOLUMIO_DIRS = folders separated by ";", each with app/, node_modules/ and that
// player's node (node or node.exe). LITGUI_OLD_ADAPTER = an older volumio-adapter.js (as .mjs) that
// has to bring the same player down.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { VolumioAdapter } from "../src/adapters/volumio-adapter.js";

const RealWebSocket = globalThis.WebSocket;
const FAVOURITES = { navigation: { lists: [{ items: [{ uri: "a" }] }] } };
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
  get events() { return this.sent.filter((m) => m.startsWith("42")).map((m) => JSON.parse(m.slice(2))[0]); }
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

timed("running player: MPD is asked about with the first requests, and lists go out at once", async () => {
  const { adapter, socket } = await connected();
  assert.deepEqual(socket.events, ["getState", "getBrowseSources", "getQueue", "getMyCollectionStats"]);
  socket.receive("pushMyCollectionStats", { songs: 1 });
  const answer = adapter.call("favorites_list");
  await tick();
  assert.equal(socket.events.at(-1), "browseLibrary");
  socket.receive("pushBrowseLibrary", FAVOURITES);
  assert.deepEqual((await answer).response.items, [{ uri: "a" }]);
  mock.timers.tick(20000);
  assert.equal(socket.events.filter((e) => e === "getMyCollectionStats").length, 1);
  await adapter.disconnect();
});

timed("starting player: song requests wait, in order, everything else goes out", async () => {
  const { adapter, socket } = await connected();
  socket.receive("pushMyCollectionStats", "");
  const calls = [
    adapter.call("favorites_list"), adapter.call("search", { query: "abc" }), adapter.call("queue_add", { uri: "a" }),
    adapter.call("replace_and_play", { uri: "a" }), adapter.call("playlist_play", { name: "p" }),
    adapter.call("playlist_enqueue", { name: "p" }), adapter.call("favorites_add", { uri: "a" }),
    adapter.call("playlist_add_track", { name: "p", uri: "a" }),
  ];
  const free = adapter.call("queue_get");
  await tick();
  assert.deepEqual(socket.events.slice(4), ["getQueue"]);
  socket.receive("pushQueue", []);
  await free;
  mock.timers.tick(1000);
  assert.equal(socket.events.at(-1), "getMyCollectionStats");
  socket.receive("pushMyCollectionStats", { songs: 1 });
  await tick();
  assert.deepEqual(socket.events.slice(6), [
    "getQueue", "browseLibrary", "search", "addToQueue", /* replaceAndPlay: a newer one came */ "playPlaylist", "enqueue", "addToFavourites", "addToPlaylist",
  ]);
  await adapter.disconnect();
  await Promise.all(calls);
});

timed("starting player: of several songs to play now, only the newest is sent", async () => {
  const { adapter, socket } = await connected();
  const calls = [
    adapter.call("replace_and_play", { uri: "a" }), adapter.call("playlist_play", { name: "p" }),
    adapter.call("queue_add", { uri: "c" }), adapter.call("replace_and_play", { uri: "b" }),
  ];
  socket.receive("pushMyCollectionStats", { songs: 1 });
  assert.deepEqual((await Promise.all(calls)).map((r) => r.response.success), [false, false, true, true]);
  assert.deepEqual(socket.sent.slice(-2), ['42["addToQueue",{"uri":"c"}]', '42["replaceAndPlay",{"uri":"b"}]']);
  await adapter.disconnect();
});

timed("starting player: after a stop no held song starts", async () => {
  const { adapter, socket } = await connected();
  const calls = [adapter.call("replace_and_play", { uri: "a" }), adapter.call("queue_add", { uri: "b" })];
  await adapter.stop();
  socket.receive("pushMyCollectionStats", { songs: 1 });
  assert.deepEqual((await Promise.all(calls)).map((r) => r.response.success), [false, true]);
  assert.ok(!socket.events.includes("replaceAndPlay"));
  await adapter.disconnect();
});

timed("a Volumio that said \"not yet\" and then nothing: not ready, the request ends unsent", async () => {
  const { adapter, socket } = await connected();
  socket.receive("pushMyCollectionStats", "");
  const answer = adapter.call("queue_add", { uri: "a" });
  await tick();
  for (let s = 0; s < 30; s++) {
    mock.timers.tick(1000);
    socket.listeners.message({ data: "3" }); // still connected
    await tick();
  }
  assert.equal((await answer).response.success, false);
  assert.ok(!socket.events.includes("addToQueue"));
  await adapter.disconnect();
});

timed("a browse without a URI still sends an object", async () => {
  const { adapter, socket } = await connected();
  socket.receive("pushMyCollectionStats", { songs: 1 });
  const answer = adapter.call("browse", {});
  await tick();
  assert.equal(JSON.parse(socket.sent.at(-1).slice(2))[1].uri, "");
  await adapter.disconnect();
  await answer;
});

timed("panel: an add that wasn't sent doesn't say it was added", async () => {
  globalThis.window ??= { location: { hostname: "player", port: "7777", search: "" }, innerWidth: 1200, addEventListener() {}, removeEventListener() {} };
  await import("../src/volumio-panel.js");
  const panel = new (customElements.get("volumio-panel"))();
  const asked = [];
  panel._adapter = { ready: true, getState: () => ({ queuePosition: 0 }), call: async (service) => { asked.push(service); return { response: { success: false } }; } };
  panel._getDefaultClickAction = () => "add_to_queue";
  await panel._onTrackPlay({ detail: { uri: "a" } });
  assert.equal(panel._toastMessage, "Failed to add to queue");
  panel._queue = [{}, {}, {}];
  panel._ctxTarget = { uri: "a" };
  await panel._onContextAction({ detail: { action: "play_next" } });
  assert.deepEqual(asked, ["queue_add", "queue_add"]);
  assert.equal(panel._toastMessage, "Action failed");
});

timed("MPD never comes up: the request ends without being sent", async () => {
  const { adapter, socket } = await connected();
  const answer = adapter.call("queue_add", { uri: "a" });
  await tick();
  for (let s = 0; s < 31; s++) {
    socket.receive("pushMyCollectionStats", "");
    mock.timers.tick(1000);
  }
  assert.equal((await answer).response.success, false);
  assert.ok(!socket.events.includes("addToQueue"));
  await adapter.disconnect();
});

timed("a Volumio that never answers the question: requests go out after 21 s", async () => {
  const { adapter, socket } = await connected();
  const answer = adapter.call("queue_add", { uri: "a" });
  await tick();
  for (let s = 0; s < 20; s++) mock.timers.tick(1000);
  await tick();
  assert.equal(socket.events.filter((e) => e === "getMyCollectionStats").length, 1);
  assert.ok(!socket.events.includes("addToQueue"));
  mock.timers.tick(1000);
  assert.equal((await answer).response.success, true);
  await adapter.disconnect();
});

timed("connection lost while waiting: nothing is sent, and the next connection asks again", async () => {
  const { adapter, socket } = await connected();
  socket.receive("pushMyCollectionStats", "");
  const answer = adapter.call("queue_add", { uri: "a" });
  await tick();
  socket.readyState = 3;
  socket.listeners.close({ code: 1006 });
  assert.equal((await answer).response.success, false);
  mock.timers.tick(5000);
  const next = FakeSocket.last;
  assert.notEqual(next, socket);
  next.listeners.message({ data: "40" });
  assert.equal(next.events.at(-1), "getMyCollectionStats");
  assert.ok(!next.events.includes("addToQueue"));
  await adapter.disconnect();
});

// ── Volumio's own files ───────────────────────────────────

const dirs = (process.env.LITGUI_VOLUMIO_DIRS || "").split(";").filter(Boolean);
const standin = fileURLToPath(new URL("../../tests/startup/volumio-standin.cjs", import.meta.url));

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function volumio(dir, port, mpdAfterMs) {
  const node = ["node.exe", "node"].map((n) => path.join(dir, n)).find((p) => fs.existsSync(p));
  const child = spawn(node, [standin, dir, String(port), String(mpdAfterMs)]);
  const player = { out: "", stop: () => child.kill(), exited: new Promise((r) => child.on("exit", r)) };
  child.stdout.on("data", (d) => { player.out += d; });
  child.stderr.on("data", (d) => { player.out += d; });
  player.says = async (text) => {
    for (let i = 0; i < 400 && !player.out.includes(text); i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(player.out.includes(text), `no "${text}" in: ${player.out}`);
  };
  await player.says("listening");
  return player;
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

for (const dir of dirs) {
  const name = path.basename(dir);

  test(`${name}: lists asked for right after a restart don't end Volumio`, async () => {
    const port = await freePort();
    let player = await volumio(dir, port, 0);
    await player.says("mpd ready");
    const adapter = new VolumioAdapter();
    const queues = [];
    adapter.onQueueChange((q) => queues.push(q.length));
    await adapter.connect({ host: "127.0.0.1", port });
    assert.equal((await adapter.call("favorites_list")).response.items.length, 3);
    player.stop();
    await player.exited;
    player = await volumio(dir, port, 2500);
    while (adapter._handshakeComplete) await pause(10); // the old connection's end can show late on a busy PC
    adapter.reconnectNow();
    while (!adapter._handshakeComplete) await pause(10);
    const [favourites, tidal, found] = await Promise.all([
      adapter.call("favorites_list"), adapter.call("browse", { uri: "tidal://x" }), adapter.call("search", { query: "abc" }),
    ]);
    assert.ok(player.out.includes("mpd ready"));
    assert.equal(favourites.response.items.length, 3);
    assert.equal(tidal.response.navigation.lists[0].items.length, 3);
    assert.ok(found.response.navigation.isSearchResult);
    assert.ok(queues.length >= 2 && queues.every((n) => n === 3), "the queue of each start, never the empty one from before it was read");
    await pause(700); // Volumio looks up the songs after its answer
    assert.ok(!player.out.includes("FATAL"), player.out);
    await adapter.disconnect();
    player.stop();
  });

  test(`${name}: on a running player the first list of a connection takes no longer`, async (t) => {
    const port = await freePort();
    const player = await volumio(dir, port, 0);
    await player.says("mpd ready");
    const times = [];
    for (let i = 0; i < 20; i++) {
      const adapter = new VolumioAdapter();
      await adapter.connect({ host: "127.0.0.1", port });
      const t0 = performance.now();
      await adapter.call("favorites_list");
      times.push(performance.now() - t0);
      await adapter.disconnect();
    }
    times.sort((a, b) => a - b);
    t.diagnostic(`median ${times[10].toFixed(1)} ms`);
    assert.ok(times[10] < 100);
    player.stop();
  });

  test(`${name}: a line that goes silent is noticed`, async () => {
    const port = await freePort();
    const player = await volumio(dir, port, 0);
    await player.says("mpd ready");
    let cut = false;
    const ends = [];
    const line = net.createServer((page) => { // to the player and back, until it is cut without a word
      const there = net.connect(port, "127.0.0.1");
      ends.push(page, there);
      for (const [from, to] of [[page, there], [there, page]]) from.on("data", (d) => { if (!cut) to.write(d); }).on("error", () => {});
      page.on("close", () => there.destroy());
    });
    await new Promise((r) => line.listen(0, "127.0.0.1", r));
    const adapter = new VolumioAdapter();
    const arrived = new Promise((r) => adapter.onQueueChange(r));
    await adapter.connect({ host: "127.0.0.1", port: line.address().port });
    await arrived;
    adapter._pingIntervalMs = 18000; // a ping every 16 s instead of every 23, still longer than the wait for a pong
    adapter._startPingLoop();
    await pause(17000);
    assert.ok(adapter._handshakeComplete, "answered: kept");
    cut = true;
    const t0 = performance.now();
    while (adapter._handshakeComplete && performance.now() - t0 < 35000) await pause(50);
    const noticed = !adapter._handshakeComplete;
    await adapter.disconnect();
    for (const end of ends) end.destroy(); // an open one would keep the run from ending
    line.close();
    player.stop();
    assert.ok(noticed, `still connected (the player announces ${adapter._pingTimeoutMs} ms)`);
  });

  test(`${name}: the older client ends it`, { skip: !process.env.LITGUI_OLD_ADAPTER }, async () => {
    const { VolumioAdapter: Old } = await import(pathToFileURL(process.env.LITGUI_OLD_ADAPTER).href);
    const port = await freePort();
    const player = await volumio(dir, port, 2500);
    const adapter = new Old();
    await adapter.connect({ host: "127.0.0.1", port });
    await adapter.call("favorites_list");
    await player.exited;
    assert.match(player.out, /FATAL.*'?then'?.*ControllerMpd\.scanFolder/);
    await adapter.disconnect();
  });
}
