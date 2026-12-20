// HAAdapter device choice: never land on an offline device, live fallback,
// explicit picks respected. Run: node --test frontend/tests
import { test } from "node:test";
import assert from "node:assert/strict";
import { HAAdapter } from "../src/adapters/ha-adapter.js";

const KEY = "volumio-selected-device";

// localStorage shim that records every write.
const storage = {
  map: new Map(),
  writes: [],
  reset(saved) {
    this.map = new Map(saved ? [[KEY, saved]] : []);
    this.writes = [];
  },
  getItem(k) {
    return this.map.has(k) ? this.map.get(k) : null;
  },
  setItem(k, v) {
    this.writes.push(["set", k, v]);
    this.map.set(k, String(v));
  },
  removeItem(k) {
    this.writes.push(["remove", k]);
    this.map.delete(k);
  },
};
Object.defineProperty(globalThis, "localStorage", {
  value: storage,
  configurable: true,
  writable: true,
});

const A = { config_entry_id: "a", name: "Office", entity_id: "media_player.office", volumio_url: "http://a:3000" };
const B = { config_entry_id: "b", name: "Living Room", entity_id: "media_player.living_room", volumio_url: "http://b:3000" };
const C = { config_entry_id: "c", name: "Kitchen", entity_id: "media_player.kitchen", volumio_url: "http://c:3000" };
const ENTITY = { a: A.entity_id, b: B.entity_id, c: C.entity_id };

// { a: "unavailable", b: "playing" } → hass.states; a missing key = entity not in hass.states.
// Each media_player comes with its quality sensors (normalizeState reads them).
function states(map) {
  const out = {};
  for (const [id, state] of Object.entries(map)) {
    out[ENTITY[id]] = { state, attributes: { media_title: `${id} track` } };
    const base = ENTITY[id].replace("media_player.", "");
    for (const suffix of ["track_type", "sample_rate", "bit_depth", "channels"]) {
      out[`sensor.${base}_${suffix}`] = { state: "unknown", attributes: {} };
    }
  }
  return out;
}

const flush = () => new Promise((r) => setImmediate(r));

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
  assert.equal(s.log.devicesEvents.length, events);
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
