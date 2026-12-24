// After an AI add from this page: the sheet closes, the queue shows at the first new song, and a toast
// says how many. Run: node --test frontend/tests
import { test } from "node:test";
import assert from "node:assert/strict";
import { bare } from "./helpers/fake-hass.mjs";
import "../src/volumio-panel.js";

const Panel = customElements.get("volumio-panel");
const ROW = 52;

/** A panel with the sheet open; the queue list's rows follow _queue, as rendered. */
function panel(fields = {}) {
  const list = {
    focused: 0,
    focus: () => { list.focused++; },
    scrollTop: 0,
    getBoundingClientRect: () => ({ top: 60 }),
    querySelectorAll: () => p._queue.map((_, i) => ({ getBoundingClientRect: () => ({ top: 60 + i * ROW - list.scrollTop }) })),
  };
  const p = bare(Panel, {
    _isMobile: true,
    _showQueue: false,
    _aiOpen: true,
    _queue: [],
    _queueScroll: null,
    _toastMessage: "",
    _toastOpen: false,
    _toastUndo: null,
    renderRoot: { querySelector: () => (p._showQueue ? list : null) },
    ...fields,
  });
  p.list = list;
  return p;
}
const placed = (added, count = added, at = undefined) => ({ detail: { added, count, at } });
const songs = (n) => Array.from({ length: n }, (_, i) => ({ uri: `u${i}` }));

test("AI add: the sheet closes, the queue opens at the first new song, a toast says how many", () => {
  const p = panel({ _queue: songs(40) });
  p._onAiPlaced(placed(25));
  assert.equal(p._aiOpen, false);
  assert.equal(p._showQueue, true);
  assert.equal(p._toastOpen, true);
  assert.equal(p._toastMessage, "Added 25 songs to the queue");
  p._scrollToAdded();
  assert.equal(p.list.scrollTop, 15 * ROW);
  assert.equal(p.list.focused, 1, "the focus goes on in the queue");
});

test("AI add: some of the tracks couldn't be loaded -> the same, and the toast says how many of how many", () => {
  const p = panel({ _queue: songs(40) });
  p._onAiPlaced(placed(24, 25));
  assert.equal(p._showQueue, true);
  assert.equal(p._toastMessage, "Added 24 of 25 songs to the queue");
});

test("AI add: someone else's songs after the new ones -> still scrolled to the first new one, where the plugin says it is", () => {
  const p = panel({ _queue: songs(30) });
  p._onAiPlaced(placed(10, 10, 1));
  p._scrollToAdded();
  assert.equal(p.list.scrollTop, ROW);
});

test("AI add: everything was in the queue already -> it opens there, and the toast says so", () => {
  const p = panel({ _queue: songs(30) });
  p._onAiPlaced(placed(0, 0, 4));
  p._scrollToAdded();
  assert.equal(p._showQueue, true);
  assert.equal(p.list.scrollTop, 4 * ROW);
  assert.equal(p._toastMessage, "Already in the queue");
});

test("AI add: the new queue arrives after the answer -> scrolled again; the user's own scrolling is left alone", () => {
  const p = panel({ _queue: songs(15) });
  p._onAiPlaced(placed(10));
  p._scrollToAdded();
  p._queue = songs(25);
  p._scrollToAdded();
  assert.equal(p.list.scrollTop, 15 * ROW);
  assert.equal(p.list.focused, 1);
  p.list.scrollTop = 3;
  p._scrollToAdded(); // any later render with the same queue
  assert.equal(p.list.scrollTop, 3);
});

test("AI add: once it has settled, a later queue change doesn't scroll", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const p = panel({ _queue: songs(25) });
  p._onAiPlaced(placed(10));
  p._scrollToAdded();
  t.mock.timers.tick(3000);
  p.list.scrollTop = 0;
  p._queue = songs(26);
  p._scrollToAdded();
  assert.equal(p.list.scrollTop, 0);
});

test("AI add: the user closed the sheet while it ran -> only the toast", () => {
  const p = panel({ _aiOpen: false, _queue: songs(25) });
  p._onAiPlaced(placed(10));
  assert.equal(p._showQueue, false);
  assert.equal(p._toastMessage, "Added 10 songs to the queue");
});

test("opening the sheet: on a phone the queue flyout goes, beside the player the queue stays", () => {
  for (const [mobile, shows] of [[true, false], [false, true]]) {
    const p = panel({ _isMobile: mobile, _showQueue: true, _aiOpen: false, _mode: "cloud" });
    p._onAiOpen();
    assert.equal(p._aiOpen, true);
    assert.equal(p._showQueue, shows);
  }
});
