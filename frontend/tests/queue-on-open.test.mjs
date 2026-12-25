// The queue is there as soon as the page opens. Volumio sends it unasked only when it changes, so it is asked for on
// every connection; until it is known the panel doesn't say it is empty.  node --test frontend/tests/queue-on-open.test.mjs
import { test, mock } from "node:test";
import assert from "node:assert/strict";

globalThis.window ??= { location: { hostname: "player", port: "7777", search: "" }, innerWidth: 1200, addEventListener() {}, removeEventListener() {} };
const { VolumioAdapter } = await import("../src/adapters/volumio-adapter.js");
await import("../src/volumio-panel.js");

const RealWebSocket = globalThis.WebSocket;
const songs = (n) => Array.from({ length: n }, (_, i) => ({ uri: `u${i}`, name: `Song ${i}` }));
const tick = async () => { for (let i = 0; i < 20; i++) await null; };

/** Volumio: answers nothing by itself; `asked(name)` counts requests. */
class FakeSocket {
  static OPEN = 1;
  static last = null;
  readyState = 1;
  sent = [];
  listeners = {};
  constructor() { FakeSocket.last = this; }
  addEventListener(type, fn) { this.listeners[type] = fn; }
  close() { this.readyState = 3; }
  send(m) { this.sent.push(m); }
  accept() { for (const data of ['0{"sid":"s","pingInterval":25000,"pingTimeout":5000}', "40"]) this.listeners.message({ data }); }
  receive(...event) { this.listeners.message({ data: `42${JSON.stringify(event)}` }); }
  drop() { this.readyState = 3; this.listeners.close({ code: 1006 }); }
  asked(name) { return this.sent.filter((m) => m.startsWith(`42["${name}"`)).length; }
}

/** What the queue panel says, as one text. */
const spell = (v) => (Array.isArray(v) ? v.map(spell).join("") : v?.strings ? v.strings.reduce((o, x, i) => o + x + spell(v.values[i]), "") : ["string", "number"].includes(typeof v) ? String(v) : "");

function timed(name, fn) {
  test(name, async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    globalThis.WebSocket = FakeSocket;
    const adapter = new VolumioAdapter();
    const panel = new (customElements.get("volumio-panel"))();
    panel._adapter = adapter;
    adapter.onQueueChange((queue) => { panel._queue = queue; });
    const says = () => {
      const text = spell(panel._renderQueuePanel());
      return text.includes("Queue is empty") ? "empty" : text.includes("Loading queue") ? "loading" : /(\d+) track/.exec(text)[1];
    };
    try {
      const connecting = adapter.connect({ host: "player" });
      assert.equal(says(), "loading", "not connected yet");
      FakeSocket.last.accept();
      await connecting;
      await fn({ adapter, panel, says, socket: FakeSocket.last });
    } finally {
      await adapter.disconnect();
      mock.timers.reset();
      globalThis.WebSocket = RealWebSocket;
    }
  });
}

timed("first open: the queue is asked for and shown, without any change on the player", async ({ says, socket }) => {
  assert.equal(socket.asked("getQueue"), 1);
  socket.receive("pushQueue", songs(17));
  assert.equal(says(), "17");
  socket.receive("pushMyCollectionStats", { songs: 1 });
  assert.equal(socket.asked("getQueue"), 1, "once is enough on a running player");
});

timed("a really empty queue is said to be empty as soon as the player is known to run", async ({ says, socket }) => {
  socket.receive("pushQueue", []);
  socket.receive("pushMyCollectionStats", { songs: 1 });
  socket.receive("pushQueue", []);
  assert.equal(says(), "empty");
});

timed("a slow answer: not called empty meanwhile, also when an earlier request gives up", async ({ adapter, panel, says, socket }) => {
  socket.receive("pushMyCollectionStats", { songs: 1 });
  const refreshed = panel._refreshQueue();
  socket.receive("pushState", { status: "stop" });
  const asked = adapter.call("queue_get");
  for (let s = 0; s < 30; s++) {
    mock.timers.tick(1000);
    socket.listeners.message({ data: "3" }); // still connected
    await tick();
  }
  await refreshed;
  assert.deepEqual((await asked).response.queue, []);
  assert.equal(says(), "loading");
  socket.receive("pushQueue", songs(3));
  assert.equal(says(), "3");
  const late = adapter.call("queue_get");
  for (let s = 0; s < 30; s++) { mock.timers.tick(1000); socket.listeners.message({ data: "3" }); await tick(); }
  assert.equal((await late).response.queue.length, 3, "no answer isn't an empty queue");
});

timed("a starting Volumio has not read its queue yet: asked again when it has, and its first answer isn't believed", async ({ says, socket }) => {
  socket.receive("pushQueue", []);
  socket.receive("pushMyCollectionStats", "");
  assert.equal(says(), "loading");
  assert.equal(socket.asked("getQueue"), 1);
  mock.timers.tick(1000);
  socket.receive("pushMyCollectionStats", { songs: 1 });
  assert.equal(socket.asked("getQueue"), 2);
  socket.receive("pushQueue", songs(17));
  assert.equal(says(), "17");
});

timed("after a reconnect: asked for again; the old list stays until the answer, also when Volumio was restarted", async ({ says, socket }) => {
  socket.receive("pushQueue", songs(17));
  socket.receive("pushMyCollectionStats", { songs: 1 });
  socket.drop();
  mock.timers.tick(5000);
  const next = FakeSocket.last;
  assert.notEqual(next, socket);
  next.accept();
  assert.equal(next.asked("getQueue"), 1);
  next.receive("pushQueue", []); // restarted: not read yet
  next.receive("pushMyCollectionStats", "");
  assert.equal(says(), "17");
  mock.timers.tick(1000);
  next.receive("pushMyCollectionStats", { songs: 1 });
  next.receive("pushQueue", songs(5));
  assert.equal(says(), "5");
});

timed("changed while the page slept: a dead socket is replaced and the queue asked for; a live one has kept the change", async ({ adapter, says, socket }) => {
  socket.receive("pushQueue", songs(17));
  socket.receive("pushMyCollectionStats", { songs: 1 });
  // Alive: what was sent meanwhile is read from the socket in order, before the probe's pong.
  adapter._resume("visibilitychange");
  socket.receive("pushQueue", songs(9));
  socket.listeners.message({ data: "3" });
  socket.receive("pushState", { status: "stop" });
  assert.equal(says(), "9");
  assert.equal(socket.asked("getQueue"), 1, "nothing can be missing, so it isn't loaded again on every return");
  // Dead: no pong.
  mock.timers.tick(1000);
  adapter._resume("visibilitychange");
  mock.timers.tick(5000);
  const next = FakeSocket.last;
  assert.notEqual(next, socket);
  next.accept();
  assert.equal(next.asked("getQueue"), 1);
  next.receive("pushQueue", songs(4));
  assert.equal(says(), "4");
});

/** `seconds` go by. Every socket answers in order: nothing after getQueue comes before the queue, `slow` s after it was asked for. */
function live(seconds, slow, seen) {
  for (let s = 0; s < seconds; s++) {
    const socket = FakeSocket.last;
    if (!seen.has(socket)) {
      seen.set(socket, { age: 0, pongs: 0 });
      if (seen.size > 1) socket.accept();
      socket.receive("pushState", { status: "stop" });
    }
    const at = seen.get(socket);
    at.age += 1;
    mock.timers.tick(1000);
    if (FakeSocket.last !== socket || at.age < slow) continue;
    if (at.age === slow) socket.receive("pushQueue", songs(9000));
    for (; at.pongs < socket.sent.filter((m) => m === "2").length; at.pongs++) socket.listeners.message({ data: "3" });
  }
}

timed("a huge queue on a slow line: the connection waits for it, and is watched as before afterwards", async ({ adapter, says }) => {
  const seen = new Map();
  live(30, 40, seen);
  adapter._resume("focus"); // a click into the page doesn't start it again
  live(270, 40, seen);
  assert.equal(seen.size, 1, "one connection");
  assert.equal(says(), "9000");
  for (let s = 0; s < 30; s++) mock.timers.tick(1000); // now no pong
  assert.equal([...seen.keys()][0].readyState, 3);
});

timed("a connection that dies before its first queue answer is still noticed", async ({ socket }) => {
  socket.receive("pushState", { status: "stop" });
  for (let s = 0; s < 150 && FakeSocket.last === socket; s++) mock.timers.tick(1000);
  assert.notEqual(FakeSocket.last, socket);
});

timed("no queue answer at all: asked for again when the page wakes", async ({ adapter, says, socket }) => {
  socket.receive("pushState", { status: "stop" });
  adapter._verifyPending = true; // hidden and back
  adapter._resume("visibilitychange");
  socket.listeners.message({ data: "3" });
  assert.equal(socket.asked("getQueue"), 2);
  socket.receive("pushQueue", songs(4));
  assert.equal(says(), "4");
  adapter._resume("visibilitychange");
  assert.equal(socket.asked("getQueue"), 2, "known: not again");
});

timed("the music service never starts: after 30 s an empty queue is believed", async ({ says, socket }) => {
  const answer = () => { for (let n = socket.answered ?? 0; n < socket.asked("getQueue"); n++) { socket.answered = n + 1; socket.receive("pushQueue", []); } };
  for (let s = 0; s < 29; s++) {
    answer();
    socket.receive("pushMyCollectionStats", "");
    mock.timers.tick(1000);
    socket.listeners.message({ data: "3" });
  }
  assert.equal(says(), "loading");
  for (let s = 0; s < 4; s++) {
    socket.receive("pushMyCollectionStats", "");
    answer();
    mock.timers.tick(1000);
    socket.listeners.message({ data: "3" });
  }
  assert.equal(says(), "empty");
  assert.equal(socket.asked("getQueue"), 2);
  socket.receive("pushQueue", songs(2));
  assert.equal(says(), "2");
});

timed("Play next before the queue is known: waits for it, then puts the song after the current one; no queue, no change", async ({ adapter, panel, socket }) => {
  socket.receive("pushMyCollectionStats", { songs: 1 });
  socket.receive("pushState", { status: "play", position: 2, uri: "u2" });
  panel._ctxTarget = { uri: "new", title: "New" };
  let done = panel._onContextAction({ detail: { action: "play_next" } });
  await tick();
  assert.equal(socket.asked("addToQueue"), 0);
  socket.receive("pushQueue", songs(17));
  await done;
  assert.deepEqual(JSON.parse(socket.sent.find((m) => m.startsWith('42["moveQueue"')).slice(2))[1], { from: 17, to: 3 });
  assert.equal(panel._toastMessage, "Playing next");
  adapter._queueKnown = false;
  done = panel._onContextAction({ detail: { action: "play_next" } });
  for (let s = 0; s < 30; s++) { mock.timers.tick(1000); socket.listeners.message({ data: "3" }); await tick(); }
  await done;
  assert.equal(socket.asked("addToQueue"), 1);
  assert.equal(panel._toastMessage, "Action failed");
});

timed("reconnected while hidden, then dead, and only a focus event arrives: checked at once", async ({ adapter, socket }) => {
  socket.receive("pushState", { status: "stop" });
  adapter._setStale(true); // "Updating…": no state yet since the reconnect
  adapter._resume("focus");
  mock.timers.tick(5000);
  assert.notEqual(FakeSocket.last, socket);
});
