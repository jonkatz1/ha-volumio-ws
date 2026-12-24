// HA panel + real HAAdapter with delayed service replies: multi-step queue
// commands stay on the device the user acted on when the active device
// switches mid-command; explicit picks of the current device reach the
// adapter. Run: node --test frontend/tests
import { test } from "node:test";
import assert from "node:assert/strict";
import "../src/volumio-panel.js";
import { HAAdapter } from "../src/adapters/ha-adapter.js";
import { KEY, storage, A, B, flush, slowHass, settle, bare } from "./helpers/fake-hass.mjs";

const Panel = customElements.get("volumio-panel");
const TopBar = customElements.get("volumio-top-bar");

const BOTH = { a: "playing", b: "idle" };
const A_DOWN = { a: "unavailable", b: "idle" };

// Panel on device A with a settled queue; B available.
async function onA(queue = ["a0", "a1", "a2"]) {
  storage.reset();
  const h = slowHass([A, B]);
  const adapter = new HAAdapter();
  await settle(adapter, h, BOTH, queue);
  const p = bare(Panel, {
    _mode: "ha",
    _adapter: adapter,
    _activeDeviceId: "a",
    _queue: queue.slice(),
    _queueConfirmClear: false,
    _toastMessage: "",
    _toastOpen: false,
    _toastUndo: null,
    _toastUndoData: null,
    _ctxTarget: null,
    _browseItems: [],
    _browseContext: null,
  });
  return { h, adapter, p };
}

test("Clear Queue: A drops offline mid-command → replace_and_play still goes to A, not the fallback B", async () => {
  const { h, adapter, p } = await onA();
  const done = p._onQueueClear();
  await flush();
  const [clear] = h.pending("queue_clear");
  assert.equal(clear.cei, "a");

  adapter.updateHass(h.hass(A_DOWN)); // live fallback to B while queue_clear is in flight
  assert.equal(adapter.getActiveDeviceId(), "b");
  clear.reply({});
  await flush();

  const [replay] = h.pending("replace_and_play");
  assert.equal(replay.cei, "a");
  assert.equal(replay.data.uri, "a-uri");
  replay.reply({});
  await done;
});

test("Play next: queue_add then queue_move both go to the device the user acted on", async () => {
  const { h, adapter, p } = await onA();
  p._ctxTarget = { context: "track", type: "song", uri: "x-uri", title: "x" };
  const done = p._onContextAction({ detail: { action: "play_next" } });
  await flush();
  const [add] = h.pending("queue_add");
  assert.equal(add.cei, "a");

  adapter.updateHass(h.hass(A_DOWN));
  add.reply({});
  await flush();

  const [move] = h.pending("queue_move");
  assert.equal(move.cei, "a");
  assert.deepEqual([move.data.from_index, move.data.to_index], [3, 1]);
  move.reply({});
  await done;
});

test("Undo remove: never replays A's removed item onto B after a switch during the remove", async () => {
  const { h, adapter, p } = await onA();
  const removing = p._onQueueRemove({ stopPropagation() {} }, 1);
  await flush();
  const [remove] = h.pending("queue_remove");
  assert.equal(remove.cei, "a");

  adapter.updateHass(h.hass(A_DOWN));
  p._activeDeviceId = "b";
  remove.reply({});
  await removing;
  await flush();

  const before = h.calls.length;
  p._onToastUndo({ detail: { action: "undo_queue_remove" } }); // calls it makes stay unanswered
  await flush();
  assert.deepEqual(h.calls.slice(before).filter((c) => c.cei === "b"), []);
});

test("Refresh queue: a queue_get reply from the previous device does not replace the new device's queue", async () => {
  const { h, adapter, p } = await onA();
  const refreshing = p._refreshQueue();
  await flush();
  const get = h.pending("queue_get").at(-1);
  assert.equal(get.cei, "a");

  await Promise.race([adapter.setDevice("b"), flush()]);
  p._queue = []; // the panel clears the queue on a device switch
  get.reply({ queue: ["a-late"] });
  await refreshing;
  assert.deepEqual(p._queue, []);
});

test("Picking the device already shown: top bar forwards it, the adapter records and saves it without resubscribing", async () => {
  const { h, adapter, p } = await onA();
  const events = [];
  const topBar = bare(TopBar, {
    devices: [],
    activeDeviceId: "a",
    _deviceMenuOpen: true,
    dispatchEvent: (ev) => events.push(ev),
  });
  topBar._selectDevice("a");
  assert.equal(events.length, 1);
  assert.equal(events[0].detail.config_entry_id, "a");

  const subs = h.subs.length;
  await p._onDeviceChange(events[0]);
  assert.equal(storage.getItem(KEY), "a");
  assert.equal(h.subs.length, subs);
  assert.equal(h.subs[0].unsubscribed, false);

  // An explicit pick is kept while offline: no fallback to B.
  adapter.updateHass(h.hass(A_DOWN));
  assert.equal(adapter.getActiveDeviceId(), "a");
});

test("Refresh queue: after A→B→A, a reply to the earlier A activation is dropped", async () => {
  const { h, adapter, p } = await onA();
  const refreshing = p._refreshQueue();
  await flush();
  const get = h.pending("queue_get").at(-1);
  assert.equal(get.cei, "a");

  adapter.setDevice("b");
  adapter.setDevice("a");
  await flush();
  assert.equal(adapter.getActiveDeviceId(), "a");
  p._queue = []; // the panel clears the queue on each switch
  get.reply({ queue: ["a-late"] });
  await refreshing;
  assert.deepEqual(p._queue, []);
});

for (const [path, start] of [
  ["queue row ✕", (p) => p._onQueueRemove({ stopPropagation() {} }, 1)],
  ["context menu Remove", (p) => {
    p._ctxTarget = { context: "queue", index: 1, uri: "a1-uri", title: "a1" };
    return p._onContextAction({ detail: { action: "remove" } });
  }],
]) {
  test(`Remove (${path}): switching away before it completes shows no Undo`, async () => {
    const { h, adapter, p } = await onA();
    const removing = start(p);
    await flush();
    const [remove] = h.pending("queue_remove");
    assert.equal(remove.cei, "a");

    adapter.updateHass(h.hass(A_DOWN));
    remove.reply({});
    await removing;
    assert.equal(p._toastMessage, "Removed from queue");
    assert.equal(p._toastUndo, null);
    assert.equal(p._toastUndoData, null);
  });
}

for (const [path, start] of [
  ["Add to Queue", (p) => p._onAlbumAddQueue({ detail: { uri: "album-uri" } })],
  ["Play Next", (p) => {
    p._ctxTarget = { context: "album", type: "album", uri: "album-uri", title: "Album X" };
    return p._onContextAction({ detail: { action: "play_next" } });
  }],
]) {
  test(`Album ${path}: later tracks keep the album's service and title after a switch clears the browse context`, async () => {
    const { h, adapter, p } = await onA();
    p._browseItems = [
      { type: "song", uri: "t1", title: "One" },
      { type: "song", uri: "t2", title: "Two" },
    ];
    p._browseContext = { service: "qobuz", title: "Album X" };
    start(p);
    await flush();
    const [first] = h.pending("queue_add");

    adapter.updateHass(h.hass(A_DOWN));
    p._browseContext = null; // what the panel's device-switch reset does
    first.reply({});
    await flush();

    const [, second] = h.pending("queue_add");
    assert.equal(second.cei, "a");
    assert.equal(second.data.service, "qobuz");
    assert.equal(second.data.album, "Album X");
  });
}
