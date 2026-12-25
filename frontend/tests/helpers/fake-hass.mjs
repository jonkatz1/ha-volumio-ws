// Shared fakes for the HA adapter/panel tests: localStorage shim, devices,
// hass.states builder and a hass whose queue subscriptions and service
// calls stay pending until the test releases them (delayed/overlapping
// responses).

export const KEY = "volumio-selected-device";

// localStorage shim that records every write.
export const storage = {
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

export const A = { config_entry_id: "a", name: "Office", entity_id: "media_player.office", volumio_url: "http://a:3000" };
export const B = { config_entry_id: "b", name: "Living Room", entity_id: "media_player.living_room", volumio_url: "http://b:3000" };
export const C = { config_entry_id: "c", name: "Kitchen", entity_id: "media_player.kitchen", volumio_url: "http://c:3000" };
const ENTITY = { a: A.entity_id, b: B.entity_id, c: C.entity_id };

// { a: "unavailable", b: "playing" } → hass.states; a missing key = entity not in hass.states.
// Each media_player comes with its quality sensors.
export function states(map) {
  const out = {};
  for (const [id, state] of Object.entries(map)) {
    out[ENTITY[id]] = {
      state,
      attributes: { media_title: `${id} track`, uri: `${id}-uri`, queue_position: 0 },
    };
    const base = ENTITY[id].replace("media_player.", "");
    for (const suffix of ["track_type", "sample_rate", "bit_depth", "channels"]) {
      out[`sensor.${base}_${suffix}`] = { state: "unknown", attributes: {} };
    }
  }
  return out;
}

export const flush = () => new Promise((r) => setImmediate(r));

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

/**
 * hass whose subscribe_queue and call_service requests stay pending:
 *   subs[i]:  { cei, push(queue), release(), unsubscribed, released }
 *   calls[i]: { service, cei, data, reply(response) }
 * list_devices answers at once from `h.devices`, or rejects with `h.listError` when set.
 */
export function slowHass(devices) {
  const h = { devices, subs: [], calls: [], listError: null };
  h.connection = {
    async sendMessagePromise(msg) {
      if (msg.type === "volumio_ws/list_devices") {
        if (h.listError) throw h.listError;
        return { devices: h.devices };
      }
      const d = deferred();
      const { config_entry_id: cei, ...data } = msg.service_data;
      h.calls.push({ service: msg.service, cei, data, reply: (response) => d.resolve({ response }) });
      return d.promise;
    },
    subscribeMessage(cb, msg) {
      const d = deferred();
      const sub = {
        cei: msg.config_entry_id,
        released: false,
        unsubscribed: false,
        push: (queue) => cb({ queue }),
        release: () => { sub.released = true; d.resolve(); },
      };
      h.subs.push(sub);
      return d.promise.then(() => () => { sub.unsubscribed = true; });
    },
  };
  h.hass = (map) => ({ states: states(map), connection: h.connection, callService: async () => {} });
  h.pending = (service) => h.calls.filter((c) => c.service === service);
  return h;
}

/** Connect `adapter` to `h` and settle the first device's subscription and queue_get. */
export async function settle(adapter, h, map, queue = []) {
  adapter.connect({ hass: h.hass(map), panel: {} });
  await flush();
  h.subs.at(-1).release();
  await flush();
  h.pending("queue_get").at(-1).reply({ queue });
  await flush();
}

/**
 * Component instance without constructor or Lit lifecycle: own data
 * properties shadow the reactive accessors, so methods run on plain fields.
 */
export function bare(Cls, fields) {
  const o = Object.create(Cls.prototype);
  for (const [k, v] of Object.entries(fields)) {
    Object.defineProperty(o, k, { value: v, writable: true, configurable: true });
  }
  return o;
}
