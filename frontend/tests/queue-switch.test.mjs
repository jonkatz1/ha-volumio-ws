// Another player is chosen while the queue of the one before is still on its way: that queue is never shown for the
// new one.  node --test frontend/tests/queue-switch.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { HAAdapter } from "../src/adapters/ha-adapter.js";

globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
const flush = () => new Promise((r) => setImmediate(r));

/** Home Assistant with two players; it answers when the test says so. */
function home() {
  const subs = [], gets = [];
  const later = (list, entry) => new Promise((resolve) => list.push({ ...entry, answer: resolve }));
  const connection = {
    sendMessagePromise: (m) => (m.type === "volumio_ws/list_devices"
      ? Promise.resolve({ devices: ["a", "b"].map((id) => ({ config_entry_id: id, name: id, entity_id: `media_player.${id}`, volumio_url: "" })) })
      : later(gets, { id: m.service_data.config_entry_id })),
    subscribeMessage: (push, m) => later(subs, { id: m.config_entry_id, push }),
  };
  return { subs, gets, hass: { states: {}, connection } };
}
const queue = (id) => ({ queue: [{ uri: id }] });

async function opened() {
  const { subs, gets, hass } = home();
  const adapter = new HAAdapter();
  const shown = [];
  adapter.onQueueChange((q) => shown.push(q[0].uri));
  adapter.connect({ hass, panel: {} });
  await flush();
  return { adapter, subs, gets, shown };
}

test("the first player's answer arrives after the switch: not shown, by none of its ways", async () => {
  const { adapter, subs, gets, shown } = await opened();
  subs[0].answer(() => {});
  await flush();
  assert.equal(gets[0].id, "a");
  adapter.setDevice("b");
  subs[1].answer(() => {});
  await flush();
  subs[1].push(queue("b"));
  gets[1].answer({ response: queue("b") });
  await flush();
  gets[0].answer({ response: queue("a") });
  subs[0].push(queue("a"));
  await flush();
  assert.deepEqual([gets[1].id, ...shown], ["b", "b", "b"]);
});

test("switched before the first subscription was confirmed: it is ended, the second one stays", async () => {
  const { adapter, subs, shown } = await opened();
  adapter.setDevice("b");
  const ended = [];
  subs[1].answer(() => ended.push("b"));
  await flush();
  subs[0].answer(() => ended.push("a"));
  await flush();
  assert.deepEqual(ended, ["a"]);
  subs[1].push(queue("b"));
  assert.deepEqual(shown, ["b"]);
  adapter.disconnect();
  assert.deepEqual(ended, ["a", "b"]);
});
