// HAAdapter device choice: never land on an offline device, live fallback,
// explicit picks respected. Run: node --test frontend/tests
import { test } from "node:test";
import assert from "node:assert/strict";
import { HAAdapter } from "../src/adapters/ha-adapter.js";
import { KEY, storage, A, B, C, states, flush, slowHass, settle } from "./helpers/fake-hass.mjs";

async function load({ devices, saved, initial }) {
  storage.reset(saved);
  const log = { subscribes: [], unsubs: [], devicesEvents: [] };
  const h = { devices };
  const connection = {
    async sendMessagePromise(msg) {
      if (msg.type === "volumio_ws/list_devices") return { devices: h.devices };
      if (msg.type === "call_service") return { response: { queue: [] } };
      throw new Error(`unexpected message ${msg.type}`);
    },
    async subscribeMessage(cb, msg) {
      assert.equal(msg.type, "volumio_ws/subscribe_queue");
      log.subscribes.push(msg.config_entry_id);
      return () => log.unsubs.push(msg.config_entry_id);
    },
  };
  const hassWith = (map) => ({ states: states(map), connection, callService: async () => {} });
  const adapter = new HAAdapter();
  adapter.onDevicesChange((p) => log.devicesEvents.push(p.activeId));
  adapter.connect({ hass: hassWith(initial), panel: {} });
  await flush();
  return {
    adapter,
    log,
    h,
    async update(map) {
      adapter.updateHass(hassWith(map));
      await flush();
    },
  };
}

test("first device offline, nothing saved: picks the available one and saves nothing", async () => {
  // Jon's case: A failed setup (entity absent), B playing.
  const { adapter, log } = await load({ devices: [A, B], initial: { b: "playing" } });
  assert.equal(adapter.getActiveDeviceId(), "b");
  assert.equal(adapter.getState().state, "playing");
  assert.deepEqual(log.subscribes, ["b"]);
  assert.deepEqual(storage.writes, []);
});

test("saved device unavailable, another available: picks the other, saved value unchanged", async () => {
  const { adapter } = await load({ devices: [A, B], saved: "a", initial: { a: "unavailable", b: "paused" } });
  assert.equal(adapter.getActiveDeviceId(), "b");
  assert.equal(storage.getItem(KEY), "a");
  assert.deepEqual(storage.writes, []);
});

test("saved device available: picks it; a saved device is not an explicit pick, so it still falls back live", async () => {
  const s = await load({ devices: [A, B], saved: "b", initial: { a: "playing", b: "idle" } });
  assert.equal(s.adapter.getActiveDeviceId(), "b");
  await s.update({ a: "playing", b: "unavailable" });
  assert.equal(s.adapter.getActiveDeviceId(), "a");
  assert.equal(storage.getItem(KEY), "b");
  assert.deepEqual(storage.writes, []);
});

test("all unavailable at load: saved-or-first, panel state unavailable; the first device to come online is taken", async () => {
  const saved = await load({ devices: [A, B], saved: "b", initial: { a: "unavailable", b: "unavailable" } });
  assert.equal(saved.adapter.getActiveDeviceId(), "b");
  assert.equal(saved.adapter.getState().state, "unavailable");

  const first = await load({ devices: [A, B], initial: {} });
  assert.equal(first.adapter.getActiveDeviceId(), "a");
  assert.equal(first.adapter.getState().state, "unavailable");
  await first.update({ a: "unavailable", b: "playing" });
  assert.equal(first.adapter.getActiveDeviceId(), "b");
  assert.deepEqual(storage.writes, []);
});

test("live: active goes unavailable, other available: switches once, queue resubscribed, nothing saved", async () => {
  const s = await load({ devices: [A, B], initial: { a: "playing", b: "idle" } });
  assert.equal(s.adapter.getActiveDeviceId(), "a");
  assert.deepEqual(s.log.subscribes, ["a"]);

  await s.update({ a: "unavailable", b: "idle" });
  assert.equal(s.adapter.getActiveDeviceId(), "b");
  assert.equal(s.adapter.getState().state, "idle");
  assert.deepEqual(s.log.unsubs, ["a"]);
  assert.deepEqual(s.log.subscribes, ["a", "b"]);
  assert.equal(s.log.devicesEvents.at(-1), "b");

  const events = s.log.devicesEvents.length;
  await s.update({ a: "unavailable", b: "playing" });
  await s.update({ a: "playing", b: "playing" }); // A back: no switch back mid-session
  assert.equal(s.adapter.getActiveDeviceId(), "b");
  assert.deepEqual(s.log.subscribes, ["a", "b"]);
  // A's return is announced once (its online dot), still on B.
  assert.deepEqual(s.log.devicesEvents.slice(events), ["b"]);
  assert.deepEqual(storage.writes, []);
});

test("live: an explicit setDevice pick is kept while it is offline", async () => {
  const s = await load({ devices: [A, B], initial: { a: "playing", b: "idle" } });
  await s.update({ a: "unavailable", b: "idle" });
  assert.equal(s.adapter.getActiveDeviceId(), "b"); // automatic fallback

  await s.adapter.setDevice("a"); // user goes back to the offline device on purpose
  assert.equal(s.adapter.getActiveDeviceId(), "a");
  assert.deepEqual(storage.writes, [["set", KEY, "a"]]);

  await s.update({ a: "unavailable", b: "playing" });
  await s.update({ b: "playing" });
  assert.equal(s.adapter.getActiveDeviceId(), "a");
  assert.equal(s.adapter.getState().state, "unavailable");
  assert.deepEqual(s.log.subscribes, ["a", "b", "a"]);
});

test("live: all briefly unavailable then back (HA restart): no switch", async () => {
  // Saved A offline at load → fallback B.
  const s = await load({ devices: [A, B], saved: "a", initial: { a: "unavailable", b: "playing" } });
  assert.equal(s.adapter.getActiveDeviceId(), "b");

  await s.update({ a: "unavailable", b: "unavailable" });
  assert.equal(s.adapter.getActiveDeviceId(), "b");
  assert.equal(s.adapter.getState().state, "unavailable");
  await s.update({});
  assert.equal(s.adapter.getActiveDeviceId(), "b");
  await s.update({ a: "playing", b: "playing" });
  assert.equal(s.adapter.getActiveDeviceId(), "b");

  assert.deepEqual(s.log.subscribes, ["b"]);
  assert.equal(storage.getItem(KEY), "a");
  assert.deepEqual(storage.writes, []);
});

test("'unknown' counts as available", async () => {
  const s = await load({ devices: [A, B], initial: { a: "playing", b: "unknown" } });
  assert.equal(s.adapter.getActiveDeviceId(), "a");
  await s.update({ a: "unavailable", b: "unknown" });
  assert.equal(s.adapter.getActiveDeviceId(), "b");
});

test("missing quality sensors (e.g. disabled) read as null instead of throwing", async () => {
  storage.reset();
  const adapter = new HAAdapter();
  adapter.connect({
    hass: {
      // Only the media_player and one of its four quality sensors.
      states: {
        [A.entity_id]: { state: "playing", attributes: { media_title: "a track" } },
        "sensor.office_sample_rate": { state: "44.1 kHz", attributes: {} },
      },
      connection: {
        async sendMessagePromise(msg) {
          if (msg.type === "volumio_ws/list_devices") return { devices: [A] };
          return { response: { queue: [] } };
        },
        async subscribeMessage() {
          return () => {};
        },
      },
      callService: async () => {},
    },
    panel: {},
  });
  await flush();
  const s = adapter.getState();
  assert.equal(s.state, "playing");
  assert.equal(s.samplerate, "44.1 kHz");
  assert.equal(s.trackType, null);
  assert.equal(s.bitdepth, null);
  assert.equal(s.channels, null);
});

test("refreshDevices applies the same rules after entries are added or removed", async () => {
  const s = await load({ devices: [A, B], saved: "a", initial: { a: "unavailable", b: "playing" } });
  assert.equal(s.adapter.getActiveDeviceId(), "b");

  // Entry added: the active fallback device stays.
  s.h.devices = [A, B, C];
  await s.update({ a: "unavailable", b: "playing", c: "idle" });
  await s.adapter.refreshDevices();
  assert.equal(s.adapter.getActiveDeviceId(), "b");
  assert.equal(s.adapter.getDevices().length, 3);

  // Active entry removed while the saved device is still offline: next available, not the saved one.
  s.h.devices = [A, C];
  await s.adapter.refreshDevices();
  assert.equal(s.adapter.getActiveDeviceId(), "c");
  assert.deepEqual(s.log.subscribes, ["b", "c"]);
  assert.equal(storage.getItem(KEY), "a");
  assert.deepEqual(storage.writes, []);
});

// ── Overlapping queue responses (delayed subscriptions / queue_get) ──

test("queue: a late push or queue_get reply from the previous device never reaches listeners", async () => {
  storage.reset();
  const h = slowHass([A, B, C]);
  const adapter = new HAAdapter();
  let queue = null;
  adapter.onQueueChange((q) => { queue = q; });
  await settle(adapter, h, { a: "playing", b: "playing", c: "playing" }, ["a1"]);
  assert.deepEqual(queue, ["a1"]);

  // A → B: B subscribes, its queue_get is still in flight when the user moves on to C.
  adapter.setDevice("b");
  await flush();
  const subB = h.subs.at(-1);
  subB.release();
  await flush();
  const getB = h.pending("queue_get").at(-1);
  assert.equal(getB.cei, "b");

  adapter.setDevice("c");
  await flush();
  h.subs.at(-1).release();
  await flush();
  h.pending("queue_get").at(-1).reply({ queue: ["c1"] });
  await flush();
  assert.deepEqual(queue, ["c1"]);

  getB.reply({ queue: ["b-late"] }); // B's reply lands after C's
  subB.push(["b-push"]); // and a push B sent before its unsubscribe took effect
  h.subs[0].push(["a-push"]);
  await flush();
  assert.deepEqual(queue, ["c1"]);
});

test("queue: B→C→B with subscriptions resolving out of order keeps exactly one live subscription", async () => {
  storage.reset();
  const h = slowHass([A, B, C]);
  const adapter = new HAAdapter();
  await settle(adapter, h, { a: "playing", b: "playing", c: "playing" });

  adapter.setDevice("b");
  adapter.setDevice("c");
  adapter.setDevice("b");
  await flush();
  const [, b1, c, b2] = h.subs;
  assert.deepEqual([b1.cei, c.cei, b2.cei], ["b", "c", "b"]);

  b2.release();
  await flush();
  b1.release();
  c.release();
  await flush();

  const live = () => h.subs.filter((s) => s.released && !s.unsubscribed);
  assert.deepEqual(live(), [b2]);
  adapter.disconnect();
  assert.deepEqual(live(), []);
});

test("refresh-driven switch notifies listeners before the new device's first queue arrives", async () => {
  storage.reset();
  const h = slowHass([A, B]);
  const adapter = new HAAdapter();
  // Mirrors the panel: a device switch clears the shown queue.
  let queue = null;
  let activeId = "";
  adapter.onDevicesChange((p) => {
    if (activeId && p.activeId !== activeId) queue = [];
    activeId = p.activeId || "";
  });
  adapter.onQueueChange((q) => { queue = q; });
  await settle(adapter, h, { a: "playing", b: "playing" }, ["a1"]);
  assert.deepEqual(queue, ["a1"]);

  // A's entry is removed; refresh lands on B.
  h.devices = [B];
  const refreshed = adapter.refreshDevices();
  await flush();
  const subB = h.subs.at(-1);
  assert.equal(subB.cei, "b");
  subB.release();
  await flush();
  subB.push(["b1"]); // HA sends the current queue right after subscribing
  h.pending("queue_get").at(-1).reply({ queue: ["b1"] });
  await refreshed;
  await flush();
  assert.equal(activeId, "b");
  assert.deepEqual(queue, ["b1"]);
});

test("device discovery failure on refresh tears down the queue, including a subscription still in flight", async () => {
  storage.reset();
  const h = slowHass([A, B]);
  const adapter = new HAAdapter();
  adapter.connect({ hass: h.hass({ a: "playing", b: "playing" }), panel: {} });
  await flush();
  const subA = h.subs.at(-1);
  assert.equal(subA.cei, "a");

  h.listError = new Error("list_devices failed");
  const error = console.error;
  console.error = () => {};
  try {
    await adapter.refreshDevices();
  } finally {
    console.error = error;
  }
  assert.equal(adapter.getActiveDeviceId(), null);

  subA.release(); // A's subscription resolves after the failure
  await flush();
  assert.equal(subA.unsubscribed, true);
  assert.deepEqual(h.pending("queue_get").filter((c) => c.cei === "a"), []);
});
