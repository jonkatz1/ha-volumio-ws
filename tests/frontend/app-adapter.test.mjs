// P9-A: the phone app's adapter over a fake LitNet, and the vectors shared with the app's Kotlin
// tests (tests/fixtures/p9-*.json; litgui-app runs copies of the same files).
// Run: node --test tests/frontend/app-adapter.test.mjs   (npm ci in frontend/ first)
import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const fixture = (name) => JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8"));
const taps = fixture("p9-taps.json");
const eio3 = fixture("p9-eio3.json");
const artRefs = fixture("p9-art-refs.json");
const pluginStates = fixture("p9-plugin-state.json");
const { parseTap } = createRequire(import.meta.url)("../../plugin/tap-command.js");

globalThis.window = { addEventListener() {}, removeEventListener() {}, location: { hostname: "localhost" } };
globalThis.document = { visibilityState: "visible", addEventListener() {}, removeEventListener() {}, createTreeWalker: () => ({}) };
globalThis.requestAnimationFrame = (fn) => fn();
for (const level of ["info", "warn", "error"]) mock.method(console, level, () => {});

const { AppAdapter, createAdapter } = await import("../../frontend/src/adapters/index.js");
const { AppCache, IdbStore, LAST_MAX_BYTES, PAGE_TTL_MS } = await import("../../frontend/src/utils/app-cache.js");
const { loadArt } = await import("../../frontend/src/utils/art-loader.js");
const { playerStatus } = await import("../../frontend/src/utils/player-status.js");

const ME = { id: "uuid-1", name: "Office", address: "192.168.1.20", online: true, plugin: "current", manual: false, lastSeen: 1000 };
const OPEN = '0{"sid":"s","pingInterval":25000,"pingTimeout":5000}';
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

class MemoryStore {
  constructor() { this.m = new Map(); this.t = new Map(); }
  async metas() { return [...this.m.values()].map((m) => ({ ...m })); }
  async bytes(k) { return this.t.get(k); }
  async touch(m) { this.m.set(m.k, { ...m }); }
  async put(m, bytes) { this.m.set(m.k, { ...m }); this.t.set(m.k, bytes); }
  async delete(keys) { for (const k of keys) { this.m.delete(k); this.t.delete(k); } }
}

class FakePipe extends EventTarget {
  readyState = 0;
  sent = [];
  send(d) { this.sent.push(d); }
  close() {
    if (this.readyState >= 2) return;
    this.drop(1005);
  }
  drop(code = 1006) { this.readyState = 3; this.dispatchEvent(Object.assign(new Event("close"), { code })); }
  frame(data) { this.dispatchEvent(new MessageEvent("message", { data })); }
  event(...event) { this.frame(`42${JSON.stringify(event)}`); }
  open() { this.readyState = 1; this.dispatchEvent(new Event("open")); }
  accept(started = { songs: 1 }) { this.open(); this.frame(OPEN); this.frame("40"); this.event("pushMyCollectionStats", started); }
  asked(name) { return this.sent.filter((s) => s.startsWith(`42["${name}"`)).length; }
}

function fakeLitNet() {
  const net = {
    pipes: [], looks: 0, anchors: [], taps: [], tapPipes: [], rests: [], arts: [], artCleared: 0, watchers: new Set(), players: [ME],
    onTap: async (body) => ({ status: 200, body: { id: body.id, outcome: "ok", state: null } }),
    openSocket(id, anchor) { assert.equal(id, ME.id); net.anchors.push(anchor); const p = new FakePipe(); net.pipes.push(p); return p; },
    tap(id, body, pipe) { assert.equal(id, ME.id); net.taps.push(body); net.tapPipes.push(net.pipes.indexOf(pipe)); return net.onTap(body); },
    async rest(id, endpoint, data) { net.rests.push([id, endpoint, data]); return { status: 200, body: { success: true, data: { success: true, value: "bio" } } }; },
    artBase: (id) => `https://localhost/_litnet/art/${id}`,
    async art(id, ref) { net.arts.push([id, ref]); return new Response("img"); },
    look() { net.looks++; },
    async clearArt() { net.artCleared++; },
    onPlayers(cb) { net.watchers.add(cb); cb(net.players); return () => net.watchers.delete(cb); },
    get pipe() { return net.pipes.at(-1); },
  };
  return net;
}

let adapters = [];
beforeEach(() => mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_800_000_000_000 }));
afterEach(async () => {
  for (const a of adapters) await a.disconnect();
  adapters = [];
  mock.timers.reset();
});

async function start({ net = fakeLitNet(), cache = new AppCache(new MemoryStore()) } = {}) {
  const a = createAdapter("app");
  adapters.push(a);
  a.connect({ litnet: net, playerId: ME.id, cache, anchor: "cloud-1" }).catch(() => {});
  await flush();
  return { a, net, cache };
}

async function connected(opts, state = taps.actions[0].state) {
  const s = await start(opts);
  s.net.pipe.accept();
  s.net.pipe.event("pushState", { ...state });
  await flush();
  return s;
}

// ── Shared vectors ──────────────────────────────────────────

for (const c of taps.actions) {
  test(`tap: ${c.name}`, async () => {
    const { a, net } = await connected({}, c.state);
    const [method, ...args] = [c.call].flat();
    await a[method](...args);
    if (!c.request) return assert.deepEqual(net.taps, []);
    assert.equal(net.taps.length, 1);
    const { id, ...rest } = net.taps[0];
    assert.deepEqual(rest, c.request);
    assert.ok(parseTap(net.taps[0]), "the plugin accepts it");
    assert.equal(net.pipe.asked("play") + net.pipe.asked("pause"), 0, "never on the socket");
  });
}

test("tap: bodies the plugin refuses", () => {
  for (const c of taps.refused) assert.equal(parseTap(c.body), null, c.name);
});

for (const c of taps.answers) {
  test(`tap answer: ${c.name}`, async () => {
    const { a, net } = await connected();
    net.onTap = async (body) => ({ status: c.status, body: c.body && { id: body.id, ...c.body } });
    assert.equal(await a._tap("pause"), c.outcome);
    if (c.body?.state) assert.equal(a.getState().state, "paused");
  });
}

for (const t of eio3.transcripts) {
  test(`socket: ${t.name}`, async () => {
    const { a, net } = await start();
    let queue = [];
    a.onQueueChange((q) => { queue = q; });
    net.pipe.open();
    const expected = [];
    for (const [from, frame] of t.frames) {
      if (from === "player") net.pipe.frame(frame);
      else expected.push(frame);
      await flush();
    }
    assert.deepEqual(net.pipe.sent, expected);
    const { queue: length, ...state } = t.shows;
    const shown = a.getState();
    for (const [k, v] of Object.entries(state)) assert.deepEqual(shown[k], v, k);
    if (length !== undefined) assert.equal(queue.length, length);
  });
}

test("art: player art goes through LitNet, web art through the page", async () => {
  const { a, net } = await start();
  URL.createObjectURL = () => "blob:x";
  const fetched = [];
  mock.method(globalThis, "fetch", async (url) => { fetched.push(url); return new Response("img"); });
  for (const ref of artRefs.player) await loadArt(`${a.getVolumioUrl()}${ref}`);
  for (const url of artRefs.web) await loadArt(url);
  assert.deepEqual(net.arts, artRefs.player.map((ref) => [ME.id, ref]));
  assert.deepEqual(fetched, artRefs.web);
});

test("art keeps to the player's own path: out to the queue, and back from other panels", async () => {
  const { a, net } = await connected();
  await a.call("queue_add", { uri: "u", albumart: `${a.getVolumioUrl()}/albumart?web=x` });
  await a.call("queue_add", { uri: "u", albumart: "https://static.qobuz.com/1.jpg" });
  assert.deepEqual(net.pipe.sent.filter((s) => s.includes("addToQueue")).map((s) => JSON.parse(s.slice(2))[1].albumart), ["/albumart?web=x", "https://static.qobuz.com/1.jpg"]);

  let queue;
  a.onQueueChange((q) => { queue = q; });
  net.pipe.event("pushQueue", ["http://192.168.1.20:3000/albumart?web=x", "https://0a1b.litgui.app/albumart", "https://static.qobuz.com/1.jpg", "/albumart?web=y"].map((albumart) => ({ albumart })));
  assert.deepEqual(queue.map((i) => i.albumart), ["/albumart?web=x", "/albumart", "https://static.qobuz.com/1.jpg", "/albumart?web=y"]);
  const shown = `${a.getVolumioUrl()}/albumart?web=x`;
  net.pipe.event("pushState", { status: "play", albumart: "http://volumio.local:3000/albumart?web=x" });
  assert.equal(a.getState().albumArt, shown);
  net.onTap = async (b) => ({ status: 200, body: { id: b.id, outcome: "ok", state: { status: "pause", albumart: "http://192.168.1.20:3000/albumart?web=x" } } });
  await a.pause();
  assert.equal(a.getState().albumArt, shown);
});

test("radio logos given with http are asked for over https; streams and the player's own art are left as they are", async () => {
  const { a, net } = await connected();
  const stream = "http://stream.example/radio.mp3";
  net.pipe.event("pushState", { status: "play", service: "webradio", title: "Christmas", uri: stream, albumart: "http://cdn-profiles.tunein.com/s142273/images/logoq.png?t=1" });
  await flush();
  const shown = a.getState();
  assert.equal(shown.albumArt, "https://cdn-profiles.tunein.com/s142273/images/logoq.png?t=1");
  assert.equal(shown.uri ?? a._state.uri, stream);
  const page = a.call("browse", { uri: "radio" });
  await flush();
  const item = { service: "webradio", type: "webradio", title: "One", uri: stream };
  net.pipe.event("pushBrowseLibrary", { navigation: { lists: [{ items: [{ ...item, albumart: "http://cdn-radiotime-logos.tunein.com/s258389q.png" }, { ...item, albumart: "http://192.168.1.20:3000/albumart?web=a" }] }] } });
  const text = JSON.stringify(await page);
  assert.match(text, /"https:\/\/cdn-radiotime-logos\.tunein\.com\/s258389q\.png"/);
  assert.ok(text.includes(stream) && !text.includes("https://stream") && !text.includes("https://192.168"));
});

test("back in the app: connected again at once, however long the wait has become", async () => {
  const on = {};
  const { addEventListener } = document;
  document.addEventListener = (type, fn) => { on[type] = fn; };
  try {
    const { a, net } = await connected();
    const show = (state) => { document.visibilityState = state; on.visibilitychange(); };
    show("hidden");
    net.pipe.drop(1001); // the native layer closes it, and Android blocks the network
    for (let i = 0; i < 4; i++) {
      const n = net.pipes.length;
      for (let s = 0; net.pipes.length === n; s++) {
        assert.ok(s < 120, "it goes on trying");
        mock.timers.tick(1000);
        await flush();
      }
      net.pipe.drop(1006);
      await flush();
    }
    const n = net.pipes.length;
    mock.timers.tick(20_000);
    await flush();
    assert.equal(net.pipes.length, n, "a long wait by now");
    show("visible");
    await flush();
    assert.equal(net.pipes.length, n + 1, "not a millisecond later");
    net.pipe.accept();
    await flush();
    assert.equal(a.offline, false);
  } finally {
    document.visibilityState = "visible";
    document.addEventListener = addEventListener;
  }
});

test("player list: what each plugin state says", () => {
  for (const [plugin, { text }] of Object.entries(pluginStates.labels)) {
    assert.equal(playerStatus({ ...ME, plugin }), text);
  }
  assert.match(playerStatus({ ...ME, online: false }), /^Offline since [^.]*$/);
  assert.match(playerStatus({ ...ME, online: false }, true), /^Offline since .*\. A VPN is on and may block it\.$/);
  assert.equal(playerStatus(ME, true), "Ready");
  assert.equal(playerStatus({ ...ME, home: false }), "Ready, away from home");
  assert.equal(playerStatus({ ...ME, online: false, remote: { state: "removed" } }), "Remote access was removed for this phone.");
});

// ── Transport ───────────────────────────────────────────────

test("a tap that never left the phone is not_delivered after its retries; the id is the same", async () => {
  const { a, net } = await connected();
  net.onTap = async () => { throw Object.assign(new Error("no route"), { code: "not_sent" }); };
  const outcome = a._tap("pause");
  for (let i = 0; i < 3; i++) { await flush(); mock.timers.tick(250); }
  assert.equal(await outcome, "not_delivered");
  assert.equal(net.taps.length, 3);
  assert.equal(new Set(net.taps.map((t) => t.id)).size, 1);
});

test("a tap that reached another player: said so, sent once, and the player has to prove itself again", async () => {
  const { a, net } = await connected();
  const failed = [];
  a.onTapFailed = ({ outcome }) => failed.push([outcome, a.wrongPlayer]);
  net.onTap = async () => ({ status: 403, body: { error: "wrong_player" } });
  const both = [a._tap("pause"), a._tap("volume", 20)];
  assert.deepEqual(await Promise.all(both), ["not_delivered", "dropped"], "what waits was meant for the same player");
  assert.equal(net.taps.length, 1);
  assert.equal(net.pipes.length, 2);
  assert.equal(net.pipes[0].readyState, 3);

  net.pipe.accept();
  net.onTap = async () => ({ status: 403, body: { error: "forbidden host" } });
  await a._tap("pause");
  assert.equal(net.pipes.length, 2);
  assert.deepEqual(failed, [["not_delivered", true], ["not_delivered", false]]);
});

/** LitNet's taps answered by hand: `answers[i](status, body)`; from `ok` on they succeed. */
function tapsByHand(net, ok) {
  const answers = [];
  net.onTap = (body) => new Promise((resolve) => {
    if (net.taps.length > ok) resolve({ status: 200, body: { id: body.id, outcome: "ok", state: null } });
    else answers.push((status, answer) => resolve({ status, body: answer }));
  });
  return answers;
}

test("wrong_player after the page's try timed out: that connection is left once, the retry goes out on a new one", async () => {
  const { a, net } = await connected();
  const answers = tapsByHand(net, 1);
  const tap = a._tap("pause");
  const waiting = a._tap("play");
  await flush();
  mock.timers.tick(2500);
  await flush();
  answers[0](403, { error: "wrong_player" });
  await flush();
  assert.equal(await waiting, "dropped");
  assert.equal(net.pipes.length, 2);
  net.pipe.accept();
  mock.timers.tick(250);
  assert.equal(await tap, "ok");
  assert.equal(net.taps.length, 2);
  assert.equal(net.taps[0].id, net.taps[1].id);
  assert.deepEqual(net.tapPipes, [0, 1], "each try names the connection it was made on");
  assert.equal(net.pipes.length, 2);
  assert.equal(net.pipe.readyState, 1);
});

test("a tap without a connection isn't handed to the native layer", async () => {
  const { a, net } = await connected();
  net.pipe.drop();
  const tap = a._tap("pause");
  for (let i = 0; i < 3; i++) { await flush(); mock.timers.tick(250); }
  assert.equal(await tap, "not_delivered");
  assert.deepEqual(net.taps, []);
});

test("wrong_player from an earlier connection leaves a newer one and its taps alone", async () => {
  const { a, net } = await connected();
  const answers = tapsByHand(net, 2);
  const tap = a._tap("pause");
  await flush();
  net.pipe.drop();
  await flush();
  a.reconnectNow();
  net.pipe.accept();
  assert.equal(net.pipes.length, 2);
  mock.timers.tick(2500);
  await flush();
  mock.timers.tick(250);
  await flush();
  assert.equal(net.taps.length, 2, "the retry is out on the new connection");
  const waiting = a._tap("volume", 20);
  answers[0](403, { error: "wrong_player" });
  await flush();
  assert.equal(net.pipe.readyState, 1);
  answers[1](200, { id: net.taps[1].id, outcome: "ok", state: null });
  assert.deepEqual(await Promise.all([tap, waiting]), ["ok", "ok"]);
  assert.equal(net.pipes.length, 2);
});

test("a tap through the cloud: the server's answers mean what they mean in the cloud panel", async () => {
  for (const [status, error, outcome] of [
    [401, "token_revoked", "not_delivered"], [403, "subscription_required", "not_delivered"], [426, "app_upgrade_required", "not_delivered"],
    [429, "Too many requests", "limited"], [502, "plugin_outdated", "plugin_outdated"], [502, "device_refused", "refused"],
  ]) {
    const { a, net } = await connected();
    net.onTap = async () => ({ status, body: { error }, cloud: true });
    assert.equal(await a._tap("pause"), outcome, error);
    assert.equal(net.taps.length, 1, `${error}: not tried again`);
  }
  // At home the same status is the plugin's.
  const { a, net } = await connected();
  net.onTap = async () => ({ status: 404, body: null, cloud: false });
  assert.equal(await a._tap("pause"), "plugin_outdated");
});

test("home to cloud with a tap out: it is not made twice, and the user is told to look", async () => {
  const { a, net } = await connected();
  const failed = [];
  a.onTapFailed = ({ outcome }) => failed.push(outcome);
  net.onTap = async () => { throw Object.assign(new Error("no answer"), { code: "no_answer" }); };
  const next = a._tap("next");
  const waiting = a._tap("volume", 20);
  await flush();
  net.pipe.drop(4900); // the phone left the home network
  assert.equal(net.pipes.length, 2, "connected again at once, not after the backoff");
  net.pipe.accept();
  net.onTap = async () => { throw Object.assign(new Error("it may have run"), { code: "other_way" }); };
  await flush();
  mock.timers.tick(250);
  assert.equal(await next, "unknown");
  assert.equal(await waiting, "dropped", "it was aimed at what was playing before");
  assert.equal(net.taps.length, 2, "and no third try");
  assert.equal(net.taps[0].id, net.taps[1].id);
  assert.deepEqual(failed, ["unknown"]);

  // Back home: a new tap is a new tap.
  net.pipe.drop(4900);
  net.pipe.accept();
  net.onTap = async (body) => ({ status: 200, body: { id: body.id, outcome: "ok", state: null }, cloud: false });
  assert.equal(await a._tap("next"), "ok");
  assert.equal(net.taps.length, 3);
});

test("home takes no taps any more: the socket is replaced at once, the same tap goes out on the new one", async () => {
  const { a, net } = await connected();
  net.onTap = async (body) => {
    if (net.taps.length > 1) return { status: 200, body: { id: body.id, outcome: "ok", state: null }, cloud: true };
    net.pipe.drop(4900); // LitNet retires that way before it answers
    throw Object.assign(new Error("not sent"), { code: "not_sent" });
  };
  const tap = a._tap("pause");
  await flush();
  mock.timers.tick(0);
  await flush();
  assert.equal(net.pipes.length, 2);
  assert.deepEqual(net.anchors, ["cloud-1", "cloud-1"], "still what the user opened");
  net.pipe.accept();
  mock.timers.tick(1000);
  await flush();
  assert.equal(await tap, "ok");
  assert.deepEqual(net.tapPipes, [0, 1]);
  assert.equal(net.taps[0].id, net.taps[1].id);
});

test("another network while still connecting: connect again at once as well", async () => {
  const { net } = await start();
  net.pipe.drop(4900);
  assert.equal(net.pipes.length, 2);
  net.pipe.drop(1006);
  assert.equal(net.pipes.length, 2, "any other end waits for the backoff");
});

test("a refused link: said while the player can't be reached at all, not while it works at home", async () => {
  const { a, net } = await connected();
  const link = (state, more) => {
    net.players = [{ ...ME, ...more, remote: { state, ends: null } }];
    for (const cb of net.watchers) cb(net.players);
  };
  link("removed");
  assert.equal(a.remoteProblem, "");
  net.pipe.drop(4401);
  net.pipe.drop(1006);
  assert.equal(a.offline, true);
  assert.equal(a.remoteProblem, "Remote access was removed for this phone.");
  assert.equal(a.needsRelink, true);
  link("inactive", { online: false });
  assert.match(a.remoteProblem, /isn't active for this account\. Home-network control still works\.$/);
  assert.equal(a.needsRelink, false);
  const pipes = net.pipes.length;
  link("ok", { online: false });
  assert.equal(net.pipes.length, pipes + 1, "linked again: connects at once");
});

/** One tap whose tries end like `tries`: an HTTP status, "not_sent" or "timeout" (no answer). */
async function tapOutcome(mode, tries) {
  const a = createAdapter(mode);
  const left = [...tries];
  a._tapSend = async () => {
    const t = left.shift();
    if (t === "timeout") throw new Error("aborted");
    return t === "not_sent" ? null : { status: t, answer: null };
  };
  const sent = a._sendTap({ id: "x", cmd: "next" });
  for (const _ of tries) { await flush(); mock.timers.tick(250); }
  const { outcome } = await sent;
  assert.deepEqual(left, [], "every try was made");
  return outcome;
}

test("a tap an earlier try may have run is never reported as not run", async () => {
  for (const mode of ["volumio", "cloud", "app"]) {
    assert.equal(await tapOutcome(mode, ["timeout", 403]), "unknown", mode);
    assert.equal(await tapOutcome(mode, ["not_sent", "timeout", 403]), "unknown", mode);
    assert.equal(await tapOutcome(mode, ["not_sent", 403]), "not_delivered", mode);
    assert.equal(await tapOutcome(mode, [403]), "not_delivered", mode);
  }
  for (const mode of ["volumio", "app"]) {
    assert.equal(await tapOutcome(mode, ["timeout", 404]), "unknown", mode);
    assert.equal(await tapOutcome(mode, ["not_sent", 404]), "plugin_outdated", mode);
    assert.equal(await tapOutcome(mode, [404]), "plugin_outdated", mode);
  }
  assert.equal(await tapOutcome("cloud", ["timeout", 429]), "unknown");
  assert.equal(await tapOutcome("cloud", ["not_sent", 429]), "limited");
});

test("a native layer that never answers a tap does not hang the queue", async () => {
  const { a, net } = await connected();
  net.onTap = () => new Promise(() => {});
  const outcome = a._tap("pause");
  for (let i = 0; i < 40; i++) { await flush(); mock.timers.tick(250); }
  assert.equal(await outcome, "unknown");
});

test("metadata goes through LitNet's rest operation", async () => {
  const { a, net } = await connected();
  assert.equal(await a.fetchArtistBio("Joe"), "bio");
  assert.deepEqual(net.rests, [[ME.id, "metavolumio", { mode: "storyArtist", artist: "Joe" }]]);
});

test("picker: every player on the list; one that can't be opened says why and can't be picked", async () => {
  const net = fakeLitNet();
  net.players = [
    { ...ME, plugin: "outdated" },
    { ...ME, id: "b", name: "Kitchen", address: "192.168.1.21" },
    { ...ME, id: "c", name: "Bath", plugin: "none" },
    { ...ME, id: "d", name: "Attic", online: false, lastSeen: 0 },
    { ...ME, id: "e", name: "Shed", plugin: "outdated" },
    { ...ME, id: "f", name: "Hall", plugin: "unknown" },
  ];
  const { a } = await start({ net });
  assert.deepEqual(a.getDevices().map((d) => [d.config_entry_id, d.available, d.disabled, d.note]), [
    [ME.id, true, false, ""],
    ["b", true, false, ""],
    ["c", true, true, "Install LitGUI on this player"],
    ["d", false, true, "Offline"],
    ["e", true, true, "Update LitGUI on this player"],
    ["f", true, true, "Checking…"],
  ]);
  for (const cb of net.watchers) cb(net.players, true);
  assert.equal(a.getDevices()[3].note, "Offline. A VPN is on and may block it.");
  const picked = [];
  a.onPlayerSelect = (id) => picked.push(id);
  for (const id of [ME.id, "c", "d", "e", "f", "gone", "b"]) await a.setDevice(id);
  assert.deepEqual(picked, ["b"]);
  a.refreshDevices();
  assert.equal(net.looks, 1, "a menu that opens has them looked for");
});

test("picker: two players with one name say where each is", async () => {
  const net = fakeLitNet();
  net.players = [ME, { ...ME, id: "b", address: "192.168.1.21" }, { ...ME, id: "c", address: "", home: false }, { ...ME, id: "d", address: "192.168.1.22", online: false, lastSeen: 0 }, { ...ME, id: "e", name: "Attic" }];
  const { a } = await start({ net });
  assert.deepEqual(a.getDevices().map((d) => d.note), ["192.168.1.20", "192.168.1.21", "Away from home", "192.168.1.22 · Offline", ""]);
});

test("picker: a player keeps its key when its own id becomes known", async () => {
  const net = fakeLitNet();
  net.players = [ME, { ...ME, id: "uuid-2", was: "cloud-2" }];
  const { a } = await start({ net });
  assert.deepEqual(a.getDevices().map((d) => [d.config_entry_id, d.key]), [[ME.id, ME.id], ["uuid-2", "cloud-2"]]);
});

test("switching players while a tap is out: it ends with the player it was made on, and never reaches the other", async () => {
  const log = [];
  const net = fakeLitNet();
  net.players = [ME, { ...ME, id: "b", name: "Kitchen" }];
  net.openSocket = (id) => { const p = new FakePipe(); p.player = id; net.pipes.push(p); return p; };
  let answer;
  net.tap = (id, body, pipe) => { log.push([id, pipe.player, body.cmd]); return new Promise((_, reject) => { answer = reject; }); };
  const cache = new AppCache(new MemoryStore());
  const open = async (playerId) => {
    const a = createAdapter("app");
    adapters.push(a);
    a.connect({ litnet: net, playerId, cache }).catch(() => {});
    await flush();
    net.pipe.accept();
    net.pipe.event("pushState", { ...taps.actions[0].state });
    await flush();
    return a;
  };
  const a = await open(ME.id);
  a._tap("pause");
  a._tap("next"); // waits for the first
  await flush();
  // The shell mounts the other player's panel: this one is taken down (volumio-panel.js disconnectedCallback).
  await a.disconnect();
  const old = net.pipes[0];
  assert.equal(old.readyState, 3, "its connection is closed");
  const b = await open("b");
  answer(Object.assign(new Error("not sent"), { code: "not_sent" }));
  for (let i = 0; i < 20; i++) {
    mock.timers.tick(1000);
    await flush();
  }
  assert.deepEqual(log, [[ME.id, ME.id, "pause"]], "neither tried again nor followed by the waiting one");
  assert.equal(net.pipes.filter((p) => p.player === ME.id).length, 1, "nor is it connected to again");
  b._tap("pause");
  await flush();
  assert.deepEqual(log.at(-1), ["b", "b", "pause"]);
});

// ── What a tap shows before the player does ─────────────────

const PLAYING = { ...taps.actions[0].state, status: "play", uri: "qobuz://song/1", position: 0 };
const pass = async (ms) => { for (let t = 0; t < ms; t += 50) { mock.timers.tick(50); await flush(); } };

/** LitNet's taps as the player gets them: `at(n)` ms after the nth request; it runs an id once, in the order they came. */
function playerRuns(net, at) {
  const ran = [];
  const state = { ...PLAYING };
  net.onTap = (body) => {
    const n = net.taps.length;
    return new Promise((resolve) => setTimeout(() => {
      if (!ran.some((t) => t.id === body.id)) {
        ran.push({ ...body });
        if (body.cmd === "play" || body.cmd === "pause") state.status = body.cmd;
        if (body.cmd === "next") Object.assign(state, { uri: "qobuz://song/2", position: 1 });
      }
      resolve({ status: 200, body: { id: body.id, outcome: "ok", state: { ...state } } });
    }, at(n)));
  };
  return { ran, state };
}

test("a seek that is slow to arrive keeps its place before the next that was tapped after it", async () => {
  const { a, net } = await connected({}, PLAYING);
  const { ran } = playerRuns(net, (n) => (n === 1 ? 6000 : 20)); // its first request stalls, the retry gets through
  a.seek(42);
  a.next();
  assert.equal(a.skipping, "next", "shown at once all the same");
  await pass(2500);
  assert.deepEqual(net.taps.map((t) => t.cmd), ["seek"]);
  await pass(1000);
  assert.deepEqual(ran.map((t) => t.cmd), ["seek", "next"]);
  assert.equal(ran[0].at.uri, PLAYING.uri);
  assert.equal(new Set(net.taps.map((t) => t.id)).size, 2);
  await pass(4000);
  assert.equal(ran.length, 2, "the stalled request, when it does arrive, runs nothing");
});

test("pause, play, pause in a hurry: paused, on the screen all along and on the player", async () => {
  for (const at of [() => 20, (n) => (n === 1 ? 1500 : 20), (n) => (n === 2 ? 1500 : 20)]) {
    const { a, net } = await connected({}, PLAYING);
    const { ran, state } = playerRuns(net, at);
    const shown = [];
    const look = () => shown.push(a.wantedState || a.getState().state);
    a.pause(); look();
    a.play(); look();
    a.pause(); look();
    for (let t = 0; t < 4000; t += 50) { await pass(50); look(); }
    assert.deepEqual([...new Set(shown.slice(2))], ["paused"], "no older answer shows through");
    assert.deepEqual(shown.slice(0, 2), ["paused", "playing"]);
    assert.deepEqual([state.status, a.getState().state, a.wantedState], ["pause", "paused", ""]);
    assert.deepEqual(ran.map((t) => t.cmd), ["pause", "pause"], "the play was still waiting: the last pause took its place");
    assert.equal(net.taps.length, 2);
  }
});

test("play and pause show at once, and fall back with a word when the player didn't do it", async () => {
  const { a, net } = await connected({}, PLAYING);
  const answers = tapsByHand(net, 99);
  const failed = [];
  let shown = 0;
  a.onTapFailed = (f) => failed.push(f);
  a.onStateChange(() => { shown++; });
  a.playPause();
  assert.deepEqual([a.wantedState, a.getState().state, shown], ["paused", "playing", 1], "before anything is sent");
  await flush();
  answers[0](200, { id: net.taps[0].id, outcome: "ok", state: { ...PLAYING } }); // the player's state follows a moment later
  await pass(100);
  assert.equal(a.wantedState, "paused");
  net.pipe.event("pushState", { ...PLAYING, status: "pause" });
  await pass(200);
  assert.deepEqual([a.wantedState, a.getState().state, failed], ["", "paused", []]);

  a.playPause();
  assert.equal(a.wantedState, "playing");
  await flush();
  answers[1](200, { id: net.taps[1].id, outcome: "timeout", state: null });
  await pass(3000);
  assert.deepEqual([a.wantedState, a.getState().state], ["", "paused"]);
  assert.deepEqual(failed, [{ cmd: "play", outcome: "no_effect" }]);

  // Tapped again before the player got to it: aims at what the button shows.
  a.playPause();
  a.playPause();
  assert.equal(a.wantedState, "paused");
  await pass(300);
  assert.deepEqual(net.taps.slice(2).map((t) => t.cmd), ["play"]);
  answers[2](502, { error: "x" });
  await flush();
});

test("next is at work until the song changes, and says so when it doesn't", async () => {
  const { a, net } = await connected({}, PLAYING);
  const answers = tapsByHand(net, 99);
  const failed = [];
  a.onTapFailed = (f) => failed.push(f);
  a.next();
  assert.equal(a.skipping, "next");
  await flush();
  net.pipe.event("pushState", { ...PLAYING, seek: 1000 });
  assert.equal(a.skipping, "next", "the same song");
  net.pipe.event("pushState", { ...PLAYING, uri: "qobuz://song/2", position: 1 });
  assert.equal(a.skipping, "", "before the player's answer");
  answers[0](200, { id: net.taps[0].id, outcome: "timeout", state: null });
  await pass(3000);
  assert.deepEqual(failed, []);

  // Jon's phone, 24 Dec: paused, and the player ignores next.
  a.next();
  await flush();
  await pass(2500); // the page's first try gives up; the next one joins it
  answers[1](200, { id: net.taps[1].id, outcome: "timeout", state: null });
  await pass(250);
  answers[2](200, { id: net.taps[2].id, outcome: "timeout", state: null });
  await pass(1000);
  assert.equal(a.skipping, "next");
  await pass(2000);
  assert.deepEqual([a.skipping, failed], ["", [{ cmd: "next", outcome: "no_effect" }]]);

  a.prev();
  await flush();
  answers[3](200, { id: net.taps[3].id, outcome: "ok", state: null }); // the song starts again
  await flush();
  assert.deepEqual([a.skipping, failed.length], ["", 1]);
});

test("back in the app after the phone cut it off: the first tap goes out", async () => {
  const { a, net } = await connected({}, PLAYING);
  const seen = (state) => { document.visibilityState = state; a._onVisibilityChange(); };
  seen("hidden");
  for (let i = 0; i < 4; i++) { net.pipe.drop(); await pass(41_000); }
  assert.equal(a.offline, false, "that says nothing about the player");
  seen("visible");
  await flush();
  assert.deepEqual([a.offline, a.getState().state], [false, "playing"]);
  a.next();
  await flush();
  assert.equal(net.taps.length, 1);
  assert.equal(net.tapPipes[0], net.pipes.length - 1, "on the connection that is just opening");

  // Offline before: looked at again.
  a._setUnavailable(true);
  seen("hidden");
  seen("visible");
  assert.equal(a.offline, false);
});

test("the line for timing a tap on a phone", async () => {
  const { a, net } = await connected({}, PLAYING);
  console.info.mock.resetCalls();
  await a._tap("pause");
  await flush();
  const line = console.info.mock.calls.map((c) => c.arguments[0]).find((l) => l.startsWith("LitTap"));
  assert.match(line, new RegExp(`^LitTap ${net.taps[0].id} pause: sent \\d+, answered \\d+, on screen \\d+$`));
});

// ── Cache and offline ───────────────────────────────────────

const page = (title) => ({ navigation: { lists: [{ items: [{ title }] }] } });
const titleOf = (r) => r.response.navigation?.lists[0].items[0].title;

test("a page is asked for once, then shown from the cache and refreshed behind it", async () => {
  const { a, net } = await connected();
  const refreshed = [];
  a.onPageRefreshed = (p) => refreshed.push([p.service, p.data.uri, titleOf(p)]);
  const first = a.call("browse", { uri: "albums://" });
  await flush();
  net.pipe.event("pushBrowseLibrary", page("one"));
  assert.equal(titleOf(await first), "one");

  assert.equal(titleOf(await a.call("browse", { uri: "albums://" })), "one", "cached copy at once");
  await flush();
  assert.equal(net.pipe.asked("browseLibrary"), 2);
  net.pipe.event("pushBrowseLibrary", page("two"));
  await flush();
  assert.deepEqual(refreshed, [["browse", "albums://", "two"]]);

  assert.equal(titleOf(await a.call("browse", { uri: "albums://" })), "two");
  await flush();
  net.pipe.event("pushBrowseLibrary", page("two"));
  await flush();
  assert.equal(refreshed.length, 1, "nothing changed: nothing reported");
});

/** The marks of the lists asked for on this connection, oldest first. */
const refs = (net) => net.pipe.sent.filter((m) => m.startsWith('42["browseLibrary"')).map((m) => JSON.parse(m.slice(2))[1].ref);

/** Connected to a player that has shown that it returns the mark. */
async function marked() {
  const s = await connected();
  const call = s.a.call("browse", { uri: "first" });
  await flush();
  s.net.pipe.event("pushBrowseLibrary", { ...page("first"), ref: refs(s.net)[0] });
  await call;
  s.net.pipe.sent.length = 0;
  return s;
}

test("two pages asked for together go out together; each answer reaches its own, whichever comes first", async () => {
  const { a, net, cache } = await marked();
  const [x, y] = [a.call("browse", { uri: "x" }), a.call("browse", { uri: "y" })];
  await flush();
  const [rx, ry] = refs(net);
  net.pipe.event("pushBrowseLibrary", { ...page("Y"), ref: ry });
  net.pipe.event("pushBrowseLibrary", { ...page("X"), ref: rx });
  assert.deepEqual([titleOf(await x), titleOf(await y)], ["X", "Y"]);
  await flush();
  assert.equal(titleOf((await cache.page(ME.id, "browse:x")).value), "X");
  assert.equal(titleOf((await cache.page(ME.id, "browse:y")).value), "Y");
});

test("the same page asked for again before its answer is one request", async () => {
  const { a, net } = await connected();
  const both = [a.call("browse", { uri: "x" }), a.call("browse", { uri: "x" })];
  await flush();
  net.pipe.event("pushBrowseLibrary", page("X"));
  assert.deepEqual((await Promise.all(both)).map(titleOf), ["X", "X"]);
  assert.equal(net.pipe.asked("browseLibrary"), 1);
});

test("a page that never comes holds up no other and leaves the socket; its late answer is nobody's", async () => {
  const { a, net, cache } = await marked();
  const slow = a.call("browse", { uri: "slow" });
  const next = a.call("browse", { uri: "next" });
  await flush();
  const [late, now] = refs(net);
  net.pipe.event("pushBrowseLibrary", { ...page("next"), ref: now });
  assert.equal(titleOf(await next), "next");
  for (let s = 0; s < 60; s++) { mock.timers.tick(1000); net.pipe.frame("3"); await flush(); }
  assert.equal((await slow).missed, true);
  net.pipe.event("pushBrowseLibrary", { ...page("slow, late"), ref: late });
  await flush();
  assert.equal(net.pipes.length, 1);
  assert.equal(await cache.page(ME.id, "browse:slow"), null);
  assert.equal(titleOf((await cache.page(ME.id, "browse:next")).value), "next");
});

test("a player that doesn't return the mark: a page is never shown or cached as another; one given up isn't asked for unprompted", async () => {
  const { a, net, cache } = await connected();
  const x = a.call("browse", { uri: "x" });
  const favourites = a.call("favorites_list");
  await flush();
  assert.equal(net.pipe.asked("browseLibrary"), 1);
  net.pipe.event("pushBrowseLibrary", page("X"));
  await flush();
  net.pipe.event("pushBrowseLibrary", page("Favourites"));
  assert.deepEqual([titleOf(await x), (await favourites).response.items[0].title], ["X", "Favourites"]);
  await flush();
  assert.equal(titleOf((await cache.page(ME.id, "browse:x")).value), "X");
  assert.equal((await cache.page(ME.id, "favorites")).value.response.items[0].title, "Favourites");

  const slow = a.call("browse", { uri: "slow" });
  await flush();
  for (let s = 0; s < 60; s++) { mock.timers.tick(1000); net.pipe.frame("3"); await flush(); }
  assert.equal((await slow).missed, true);
  assert.equal(net.pipes.length, 2);
  assert.equal(a.wentUnanswered({ service: "browse", data: { uri: "slow" } }), true);
  assert.equal(a.wentUnanswered({ service: "browse", data: { uri: "x" } }), false);
});

test("the list Volumio sends after a removal is never shown or cached as a page, also in the app's next start", async () => {
  const kept = new Map();
  globalThis.localStorage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v), removeItem: (k) => kept.delete(k) };
  try {
    const cache = new AppCache(new MemoryStore());
    const check = async (a, net) => {
      await a.call("favorites_remove", { uri: "u" });
      const x = a.call("browse", { uri: "x" });
      await flush();
      net.pipe.event("pushBrowseLibrary", page("what is left"));
      await flush();
      assert.equal(await cache.page(ME.id, "browse:x"), null);
      net.pipe.event("pushBrowseLibrary", { ...page("X"), ref: refs(net).at(-1) });
      assert.equal(titleOf(await x), "X");
      await flush();
      assert.equal(titleOf((await cache.page(ME.id, "browse:x")).value), "X");
      await cache.clear();
    };
    const { a, net } = await connected({ cache });
    const once = a.call("browse", { uri: "first" });
    await flush();
    net.pipe.event("pushBrowseLibrary", { ...page("first"), ref: refs(net)[0] });
    await once;
    net.pipe.event("pushSystemVersion", { systemversion: "4.119" });
    net.pipe.drop();
    await pass(5000);
    net.pipe.accept();
    await flush();
    await check(a, net);
    await a.disconnect();
    assert.deepEqual([...kept], [[`litgui-list-refs:${ME.id}`, "4.119"]]);

    const later = await connected({ cache });
    await check(later.a, later.net);
  } finally {
    delete globalThis.localStorage;
  }
});

test("a search that never comes: a new socket, and it isn't asked for again unprompted", async () => {
  const { a, net, cache } = await connected();
  const slow = a.call("search", { query: "slow" });
  await flush();
  for (let s = 0; s < 60; s++) { mock.timers.tick(1000); net.pipe.frame("3"); await flush(); }
  assert.equal((await slow).missed, true);
  assert.equal(net.pipes.length, 2, "its answer can't come any more, for this search or the next");
  assert.equal(a.wentUnanswered({ service: "search", data: { query: "slow" } }), true);
  assert.equal(a.wentUnanswered({ service: "search", data: { query: "next" } }), false);
  net.pipe.accept();
  const next = a.call("search", { query: "next" });
  await flush();
  net.pipe.event("pushBrowseLibrary", { navigation: { ...page("found").navigation, isSearchResult: true } });
  assert.equal(titleOf(await next), "found");
  await flush();
  assert.ok(await cache.page(ME.id, "search:next"));
  // A connection that ends says nothing about the search that was out on it.
  const cut = a.call("search", { query: "cut" });
  await flush();
  net.pipe.drop();
  assert.equal((await cut).missed, true);
  assert.equal(a.wentUnanswered({ service: "search", data: { query: "cut" } }), false);
});

test("playlists that come too late are never shown or stored as a later answer", async () => {
  const { a, net, cache } = await connected();
  const first = net.pipe;
  a.call("playlist_list");
  await flush();
  mock.timers.tick(10_000);
  await flush();
  const next = a.call("playlist_list");
  await flush();
  first.event("pushListPlaylist", ["deleted since"]);
  if (net.pipe !== first) { // a new socket: the old one's answers can't come any more
    net.pipe.accept();
    await flush();
  }
  mock.timers.tick(10_000);
  assert.deepEqual((await next).response.playlists, []);
  await flush();
  assert.equal(await cache.page(ME.id, "playlists"), null);

  if (net.pipe.readyState !== 1) net.pipe.accept();
  const again = a.call("playlist_list");
  await flush();
  net.pipe.event("pushListPlaylist", ["now"]);
  assert.deepEqual((await again).response.playlists.length, 1);
  await flush();
  assert.ok(await cache.page(ME.id, "playlists"));
});

test("sources: a player too slow twice is listened to again as soon as it answers", async () => {
  const { a, net, cache } = await connected();
  for (let i = 0; i < 2; i++) {
    const asked = a.call("get_browse_sources");
    await flush();
    mock.timers.tick(10_000);
    await flush();
    assert.deepEqual((await asked).response.sources, []);
    if (net.pipe.readyState === 0) net.pipe.accept();
  }
  const next = a.call("get_browse_sources");
  await flush();
  net.pipe.event("pushBrowseSources", [{ name: "Albums" }]);
  assert.deepEqual((await next).response.sources, [{ name: "Albums" }]);
  await flush();
  assert.ok(await cache.page(ME.id, "sources"));
});

test("sources that come after their request gave up are reported and kept, on the same socket", async () => {
  const { a, net, cache } = await connected();
  const shown = [];
  a.onPageRefreshed = (p) => shown.push([p.service, p.response.sources.map((s) => s.name)]);
  const asked = a.call("get_browse_sources");
  await flush();
  mock.timers.tick(10_000);
  assert.equal((await asked).missed, true);
  net.pipe.event("pushBrowseSources", [{ name: "Albums" }]);
  net.pipe.event("pushBrowseSources", [{ name: "Albums" }, { name: "Qobuz" }]);
  await flush();
  assert.equal(net.pipes.length, 1);
  assert.deepEqual(shown, [["get_browse_sources", ["Albums"]], ["get_browse_sources", ["Albums", "Qobuz"]]]);
  assert.equal((await cache.page(ME.id, "sources")).value.response.sources.length, 2);
});

test("sources: an empty list is an answer; no answer, or none to be had offline, is marked missed", async () => {
  const { a, net } = await connected();
  const shown = [];
  a.onPageRefreshed = (p) => shown.push(p.response.sources);
  net.pipe.event("pushBrowseSources", null);
  net.pipe.event("pushBrowseSources", []);
  assert.deepEqual(shown, [[]]);
  await a.clearCache();
  const asked = a.call("get_browse_sources");
  await flush();
  net.pipe.event("pushBrowseSources", []);
  assert.equal((await asked).missed, undefined);
  await a.clearCache();
  net.pipe.drop();
  assert.equal((await a.call("get_browse_sources")).missed, true);
});

test("a queue over the app's limit: said so, not asked for again until the player sends it anew", async () => {
  const { a, net, cache } = await connected();
  net.pipe.event("pushQueue", [{ title: "q1" }]);
  let queue;
  a.onQueueChange((q) => { queue = q; });
  const asked = net.pipe.asked("getQueue");
  net.pipe.event("litgui:tooLarge", "pushQueue");
  await flush();
  assert.deepEqual([a.queueTooLarge, queue], [true, []]);
  assert.deepEqual((await a.call("queue_get")).response.queue, []);
  assert.equal(net.pipe.asked("getQueue"), asked);
  assert.deepEqual((await cache.last(ME.id, "queue")).value, [], "the older one isn't shown offline either");
  net.pipe.event("pushQueue", [{ title: "q2" }]);
  assert.deepEqual([a.queueTooLarge, queue.length], [false, 1]);
});

test("a queue over the limit is asked for once on each new connection", async () => {
  const { a, net } = await connected();
  net.pipe.event("litgui:tooLarge", "pushQueue");
  net.pipe.drop();
  await flush();
  mock.timers.tick(5_000);
  await flush();
  net.pipe.accept();
  assert.equal(a.queueTooLarge, true, "until the player says otherwise");
  await a.call("queue_get");
  await flush();
  assert.equal(net.pipe.asked("getQueue"), 1);
  net.pipe.event("pushQueue", [{ title: "shorter now" }]);
  await flush();
  assert.equal(a._queue.length, 1);
  assert.equal(a.queueTooLarge, false);
});

test("a queue of very many small entries is too large as well, live and from the cache", async () => {
  const entries = (n) => Array.from({ length: n }, () => ({}));
  const { a, net, cache } = await connected();
  let queue;
  a.onQueueChange((q) => { queue = q; });
  net.pipe.event("pushQueue", entries(5000));
  assert.deepEqual([a.queueTooLarge, queue.length], [false, 5000]);
  net.pipe.event("pushQueue", entries(5001));
  assert.deepEqual([a.queueTooLarge, queue.length], [true, 0]);

  await flush();
  await cache.putLast(ME.id, "queue", entries(5001)); // stored by an earlier build
  const later = await start({ cache });
  await flush();
  later.a.onQueueChange((q) => { queue = q; });
  assert.deepEqual([later.a.queueTooLarge, queue.length], [true, 0]);
});

// ── A player that restarts while the app is open ────────────

const songs = (net) => net.pipe.sent.filter((s) => /^42\["(browseLibrary|search|addToQueue|replaceAndPlay|playPlaylist|enqueue|addToFavourites|addToPlaylist)"/.test(s)).map((s) => JSON.parse(s.slice(2)).map((v) => v.uri || v.value || v.name || v));

test("the player restarts while the app is open: nothing that needs its music is sent until that has started", async () => {
  const { a, net } = await connected();
  const before = a.call("browse", { uri: "before" });
  await flush();
  net.pipe.drop();
  assert.equal((await before).missed, true, "ended at once, not after a minute");

  // By itself, after the first attempts found nobody.
  mock.timers.tick(5_000);
  await flush();
  net.pipe.drop();
  mock.timers.tick(10_000);
  await flush();
  assert.equal(net.pipes.length, 3);
  net.pipe.accept(""); // the port is open, the music isn't there yet
  net.pipe.event("pushState", { status: "stop", title: "Blues Deluxe" });
  await flush();
  assert.deepEqual([a.offline, a.getState().title], [false, "Blues Deluxe"]);
  const page1 = a.call("browse", { uri: "albums://" });
  const favourites = a.call("favorites_list");
  await flush(); // the cache is looked at first
  const added = a.call("queue_add", { uri: "a" });
  const older = a.call("replace_and_play", { uri: "b" });
  const newer = a.call("replace_and_play", { uri: "c" });
  await flush();
  for (let s = 0; s < 8; s++) {
    mock.timers.tick(1000);
    await flush();
    net.pipe.event("pushMyCollectionStats", "");
    assert.deepEqual(songs(net), [], `${s} s`);
  }
  mock.timers.tick(1000);
  net.pipe.event("pushMyCollectionStats", { songs: 1 });
  await flush();
  assert.deepEqual(songs(net), [["browseLibrary", "albums://"], ["addToQueue", "a"], ["replaceAndPlay", "c"]]);
  assert.deepEqual([await added, await older, await newer].map((r) => r.response.success), [true, false, true]);
  net.pipe.event("pushBrowseLibrary", { ...page("Albums"), ref: refs(net)[0] });
  assert.equal(titleOf(await page1), "Albums");
  await flush();
  net.pipe.event("pushBrowseLibrary", { ...page("Favourites"), ref: refs(net)[1] });
  assert.equal((await favourites).response.items[0].title, "Favourites");
  assert.equal(net.pipes.length, 3);
});

test("a page over the app's limit is answered at once and not cached", async () => {
  const { a, net, cache } = await connected();
  const asked = a.call("browse", { uri: "x" });
  await flush();
  net.pipe.event("litgui:tooLarge", "pushBrowseLibrary");
  assert.equal(titleOf(await asked), undefined);
  await flush();
  assert.equal(await cache.page(ME.id, "browse:x"), null);
});

test("a list over the limit ends its own request and no other", async () => {
  const { a, net, cache } = await marked();
  const ended = [];
  const ask = (name, service, data) => a.call(service, data).then((r) => { ended.push([name, !!r.missed]); return r; });
  ask("search 1", "search", { query: "one" });
  ask("large", "browse", { uri: "large" });
  const small = ask("small", "browse", { uri: "small" });
  await flush();
  const [large, other] = refs(net);
  net.pipe.event("litgui:tooLarge", "pushBrowseLibrary", { ref: large });
  await flush();
  assert.deepEqual(ended, [["large", true]]);
  net.pipe.event("litgui:tooLarge", "pushBrowseLibrary"); // one nobody asked for
  await flush();
  assert.equal(ended.length, 1);

  // The search is still out: the next one waits, and never gets its answer.
  const next = ask("search 2", "search", { query: "two" });
  await flush();
  assert.equal(net.pipe.asked("search"), 1);
  net.pipe.event("litgui:tooLarge", "pushBrowseLibrary", { search: true });
  await flush();
  assert.deepEqual(ended.at(-1), ["search 1", true]);
  assert.equal(net.pipe.asked("search"), 2);
  net.pipe.event("pushBrowseLibrary", { navigation: { ...page("two").navigation, isSearchResult: true } });
  assert.equal(titleOf(await next), "two");
  net.pipe.event("pushBrowseLibrary", { ...page("small"), ref: other });
  assert.equal(titleOf(await small), "small");
  await flush();
  assert.equal(titleOf((await cache.page(ME.id, "search:two")).value), "two");
  assert.equal(await cache.page(ME.id, "search:one"), null);
});

test("clear cache: an answer asked for before it is not kept, one asked for after it is", async () => {
  const { a, net, cache } = await connected();
  const before = a.call("browse", { uri: "x" });
  await flush();
  await a.clearCache();
  net.pipe.event("pushBrowseLibrary", page("X"));
  assert.equal(titleOf(await before), "X");
  await flush();
  assert.equal(await cache.page(ME.id, "browse:x"), null);
  const after = a.call("browse", { uri: "x" });
  await flush();
  net.pipe.event("pushBrowseLibrary", page("X"));
  await after;
  await flush();
  assert.ok(await cache.page(ME.id, "browse:x"));
});

test("a change to the favourites drops their cached page; an older answer doesn't bring it back", async () => {
  const { a, net, cache } = await connected();
  const list = a.call("favorites_list");
  await flush();
  net.pipe.event("pushBrowseLibrary", page("old"));
  await list;
  a.call("favorites_list"); // refresh under way while the change is made
  await flush();
  await a.call("favorites_add", { uri: "u" });
  net.pipe.event("pushBrowseLibrary", page("old"));
  await flush();
  assert.equal(await cache.page(ME.id, "favorites"), null);
});

test("offline from the start: the last state and queue, cached pages, no changes", async () => {
  const cache = new AppCache(new MemoryStore());
  const online = await connected({ cache });
  online.net.pipe.event("pushQueue", [{ title: "q1" }, { title: "q2" }]);
  const browsed = online.a.call("browse", { uri: "albums://" });
  await flush();
  online.net.pipe.event("pushBrowseLibrary", page("one"));
  await browsed;
  await flush();
  await online.a.disconnect();

  const { a, net } = await start({ cache });
  let refused = 0;
  a.onOfflineAction = () => refused++;
  net.pipe.drop();
  await flush();
  assert.equal(a.offline, true);
  assert.equal(a.stale, true);
  assert.equal(a.ready, true);
  assert.equal(a.getState().title, "Blues Deluxe");
  assert.equal((await a.call("queue_get")).response.queue.length, 2);
  assert.equal(titleOf(await a.call("browse", { uri: "albums://" })), "one");
  assert.deepEqual((await a.call("browse", { uri: "never seen" })).response, {});
  await assert.rejects(a.call("queue_add", { uri: "u" }), { code: "offline" });
  assert.equal(refused, 1);
  assert.equal(a.getActiveDevice().available, false);

  mock.timers.tick(10_000);
  await flush();
  net.pipe.accept();
  net.pipe.event("pushState", { status: "pause", title: "New" });
  assert.deepEqual([a.offline, a.stale, a.getState().title], [false, false, "New"]);
});

test("the native side finding the player again reconnects at once, before any backoff ends", async () => {
  const { net } = await connected();
  const tell = (p) => { for (const cb of net.watchers) cb([{ ...ME, ...p }]); };
  net.pipe.drop();
  tell({ online: false });
  assert.equal(net.pipes.length, 1);
  tell({ online: true, address: "192.168.1.99" });
  tell({ online: true, address: "192.168.1.99" });
  assert.equal(net.pipes.length, 2);
});

test("offline with nothing cached: unavailable, not a made-up state", async () => {
  const { a, net } = await start();
  net.pipe.drop();
  await flush();
  assert.equal(a.offline, true);
  assert.equal(a.ready, false);
  assert.equal(a.getState().state, "unavailable");
});

/** A cache whose contents take 500 ms to read, holding an old state and queue. */
async function slowCache() {
  const store = new MemoryStore();
  const cache = new AppCache(store);
  await cache.putLast(ME.id, "state", { status: "stop", title: "Old" });
  await cache.putLast(ME.id, "queue", [{ title: "old" }]);
  return new AppCache({ metas: () => store.metas(), bytes: (k) => new Promise((r) => setTimeout(() => r(store.t.get(k)), 500)), put: async () => {}, touch: async () => {}, delete: async () => {} });
}

test("a last state read late never replaces the player's own", async () => {
  const { a } = await connected({ cache: await slowCache() });
  mock.timers.tick(500);
  await flush();
  assert.equal(a.getState().title, "Blues Deluxe");
});

test("a last queue read late never replaces the player's own, even an empty one", async () => {
  const { a, net } = await start({ cache: await slowCache() });
  let queue;
  a.onQueueChange((q) => { queue = q; });
  net.pipe.accept();
  net.pipe.event("pushQueue", []); // before any state
  mock.timers.tick(500);
  await flush();
  assert.deepEqual(queue, []);
  assert.equal(a.getState().title, "Old", "the state is still the cached one");
});

test("a last state read late never replaces the one a tap brought", async () => {
  const { a, net } = await start({ cache: await slowCache() });
  net.onTap = async (b) => ({ status: 200, body: { id: b.id, outcome: "ok", state: { status: "play", title: "Now" } } });
  await a._tap("play");
  mock.timers.tick(500);
  await flush();
  assert.equal(a.getState().title, "Now");
});

test("cache: pages expire after 7 days, the last state doesn't", async () => {
  const cache = new AppCache(new MemoryStore());
  await cache.putPage("p", "browse:x", 1);
  await cache.putLast("p", "state", 2);
  mock.timers.tick(PAGE_TTL_MS + 1);
  assert.equal(await cache.page("p", "browse:x"), null);
  assert.equal((await cache.last("p", "state")).value, 2);
});

test("cache: over the limit the least recently used pages go, never the last state", async () => {
  const store = new MemoryStore();
  const cache = new AppCache(store, { maxBytes: 350 });
  const text = "x".repeat(98); // 100 bytes of JSON
  await cache.putLast("p", "state", text);
  for (const k of ["a", "b"]) { await cache.putPage("p", k, text); mock.timers.tick(1); }
  await cache.page("p", "a");
  mock.timers.tick(1);
  await cache.putPage("p", "c", text);
  const left = async (c) => (await Promise.all(["a", "b", "c"].map((k) => c.page("p", k)))).map(Boolean);
  assert.deepEqual(await left(cache), [true, false, true]);
  assert.ok(await cache.last("p", "state"));
  assert.deepEqual(await left(new AppCache(store)), [true, false, true], "the same after a restart");
});

test("cache: snapshots count too; those of players not used for longest go once no page is left", async () => {
  const store = new MemoryStore();
  const cache = new AppCache(store, { maxBytes: 250 });
  const text = "x".repeat(98);
  await cache.putPage("a", "browse:x", text);
  for (const p of ["a", "b", "c"]) { mock.timers.tick(1); await cache.putLast(p, "queue", text); }
  assert.equal(await cache.page("a", "browse:x"), null);
  const left = await Promise.all(["a", "b", "c"].map((p) => cache.last(p, "queue")));
  assert.deepEqual(left.map(Boolean), [false, true, true]);
  assert.equal([...store.t.values()].reduce((n, b) => n + b.length, 0), 200);
});

test("cache: a flood of states is written one at a time, the newest last; a clear drops what waits", async () => {
  const store = new MemoryStore();
  let writes = 0;
  let finish;
  const put = store.put;
  store.put = async (m, b) => { writes++; await new Promise((r) => { finish = r; }); return put.call(store, m, b); };
  const cache = new AppCache(store);
  for (let i = 0; i < 1000; i++) cache.putLast("p", "state", i);
  await flush();
  assert.equal(writes, 1);
  finish();
  await flush();
  finish();
  await flush();
  assert.equal(writes, 2);
  assert.equal((await cache.last("p", "state")).value, 999);

  cache.putLast("p", "state", "a");
  await flush();
  cache.putLast("p", "state", "b");
  const cleared = cache.clearPlayer("p");
  finish();
  await cleared;
  await flush();
  assert.equal(writes, 3);
});

test("cache: another version's database is emptied, not read", async () => {
  const stores = new Set(["pages", "meta"]);
  const db = { get objectStoreNames() { return [...stores]; }, deleteObjectStore: (n) => stores.delete(n),
    createObjectStore: (n) => { assert.ok(!stores.has(n)); stores.add(n); } };
  globalThis.indexedDB = { open(name, version) {
    const req = { result: db };
    queueMicrotask(() => { if (version > 1) req.onupgradeneeded(); req.onsuccess(); });
    return req;
  } };
  try {
    await new IdbStore()._db();
  } finally {
    delete globalThis.indexedDB;
  }
  assert.deepEqual([...stores], ["meta", "bytes"]);
});

test("cache: the limit counts bytes, not characters", async () => {
  const cache = new AppCache(new MemoryStore(), { maxBytes: 250 });
  const text = "日".repeat(33); // 101 bytes of JSON, 35 characters
  for (const k of ["a", "b", "c"]) { await cache.putPage("p", k, text); mock.timers.tick(1); }
  assert.deepEqual((await Promise.all(["a", "b", "c"].map((k) => cache.page("p", k)))).map((h) => h?.value), [undefined, text, text]);
});

test("cache: a last state or queue over 2 MB is not kept, nor is the one before it", async () => {
  const store = new MemoryStore();
  const cache = new AppCache(store);
  const fits = "x".repeat(LAST_MAX_BYTES - 2);
  await cache.putLast("p", "queue", fits);
  assert.equal((await cache.last("p", "queue")).value.length, fits.length);
  await cache.putLast("p", "queue", `${fits}x`);
  assert.equal(await cache.last("p", "queue"), null);
  assert.equal(store.t.size, 0);
});

test("cache: removing a player leaves the others", async () => {
  const cache = new AppCache(new MemoryStore());
  for (const p of ["a", "b"]) { await cache.putPage(p, "browse:x", p); await cache.putLast(p, "state", p); }
  await cache.clearPlayer("a");
  assert.equal(await cache.page("a", "browse:x"), null);
  assert.equal(await cache.last("a", "state"), null);
  assert.equal((await cache.page("b", "browse:x")).value, "b");
});

// ── AI playlists ────────────────────────────────────────────

test("AI: goes out for this player beside the socket; what can't be asked is said, and no answer isn't asked again", async () => {
  const { a, net } = await connected();
  const asked = [];
  net.ai = async (...args) => { asked.push(args); return { status: 403, body: { error: "consent_required" }, site: "https://preview.litgui.com" }; };
  const sent = net.pipe.sent.length;
  assert.deepEqual(await a.aiRequest({ op: "status" }), { status: 403, body: { error: "consent_required" } });
  assert.deepEqual(asked, [[ME.id, { op: "status" }]]);
  assert.equal(a.aiSite, "https://preview.litgui.com");
  assert.equal(net.pipe.sent.length, sent, "nothing to the player itself");
  assert.deepEqual([net.taps, net.rests], [[], []]);
  for (const [code, error] of [["not_sent", "no_internet"], ["not_linked", "not_linked"]]) {
    net.ai = async () => { throw Object.assign(new Error(), { code }); };
    assert.deepEqual(await a.aiRequest({ op: "status" }), { status: 0, body: { error } });
  }
  let calls = 0;
  net.ai = async () => { calls++; throw Object.assign(new Error(), { code: "no_answer" }); };
  await assert.rejects(a.aiRequest({ op: "status" }));
  assert.equal(calls, 1);
});

test("AI: needs a link that works, at home too; the queue it fills arrives over the connection in use", async () => {
  const { a, net } = await connected();
  assert.match(a.aiNeedsLink.text, /linked to this phone/);
  const now = (remote) => { net.players = [{ ...ME, remote }]; for (const cb of net.watchers) cb(net.players); };
  now({ state: "removed", ends: null });
  assert.equal(a.aiNeedsLink.button, "Re-link");
  for (const state of ["ok", "inactive", "old_app"]) {
    now({ state, ends: null });
    assert.equal(a.aiNeedsLink, null, state);
  }
  net.pipe.event("pushQueue", [{ name: "new", uri: "u" }]);
  await flush();
  assert.equal(a._queue.length, 1);
});

test("a starting player's empty queue neither replaces the last known one nor is kept", async () => {
  const cache = new AppCache(new MemoryStore());
  const first = await connected({ cache });
  first.net.pipe.event("pushQueue", [{ title: "q1" }]);
  await flush();
  const { a, net } = await start({ cache });
  net.pipe.open();
  net.pipe.frame(OPEN);
  net.pipe.frame("40");
  net.pipe.event("pushQueue", []);
  net.pipe.event("pushMyCollectionStats", "");
  await flush();
  assert.deepEqual([a.queueKnown, a._queue.length], [false, 1]);
  assert.equal((await cache.last(ME.id, "queue")).value.length, 1);
  net.pipe.event("pushMyCollectionStats", { songs: 1 });
  assert.equal(net.pipe.asked("getQueue"), 2);
  net.pipe.event("pushQueue", []);
  await flush();
  assert.deepEqual([a.queueKnown, a._queue.length], [true, 0]);
});

test("the queue is asked for once per connection", async () => {
  const { net } = await connected();
  assert.equal(net.pipe.asked("getQueue"), 1);
});
