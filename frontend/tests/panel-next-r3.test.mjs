// Panel next round 3: every key that starts in the player picker stays out of the playback
// shortcuts (Left/Right and Shift+Left/Right too), and the offline screen's "Switch device" opens
// the picker with focus on the active player. Menu height on shrink and the stacking order are
// checked in the headless harness (they need layout). Run: node --test frontend/tests
import { test } from "node:test";
import assert from "node:assert/strict";
import "../src/volumio-panel.js";
import { A, B, C, bare } from "./helpers/fake-hass.mjs";

const Panel = customElements.get("volumio-panel");
const TopBar = customElements.get("volumio-top-bar");
const settle = () => new Promise((r) => setImmediate(r));

// A top bar with a picker of three players: real TopBar methods over fake shadow-DOM nodes. Each
// node's composed path runs through the .device-selector wrapper, as in the browser.
function picker({ open = false } = {}) {
  const focused = [];
  const selector = { classList: { contains: (c) => c === "device-selector" } };
  const node = (cls, id) => ({
    cls,
    dataset: { id },
    tagName: "BUTTON",
    classList: { contains: (c) => c === cls },
    focus() { focused.push(id || cls); },
    getBoundingClientRect: () => ({ bottom: 48 }),
    getAttribute: (n) => (n === "aria-selected" ? String(id === "a") : null),
    closest(sel) { return sel === `.${cls}` ? this : sel === ".device-selector" ? selector : null; },
  });
  const toggle = node("device-toggle");
  const options = ["a", "b", "c"].map((id) => node("device-menu-item", id));
  const bar = bare(TopBar, {
    devices: [A, B, C].map((d) => ({ ...d, available: true })),
    activeDeviceId: "a",
    _deviceMenuOpen: open,
    _menuTop: 0,
    updateComplete: Promise.resolve(),
    shadowRoot: {
      querySelector: (sel) => (sel.endsWith(".device-toggle") ? toggle : null),
      querySelectorAll: (sel) => (sel === ".device-menu-item" && bar._deviceMenuOpen ? options : []),
    },
    dispatchEvent: () => {},
  });
  const key = (k, target, shiftKey = false) => ({
    key: k,
    shiftKey,
    target,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    composedPath: () => [target, selector, bar],
  });
  return { bar, toggle, options, focused, key };
}

function playingPanel(shadowRoot = null) {
  const commands = [];
  const p = bare(Panel, {
    isConnected: true,
    shadowRoot,
    _adapter: { getState: () => ({ state: "playing", position: 30, volume: 40 }) },
    _onCommand: (e) => commands.push(e.detail.command),
  });
  return { p, commands };
}

test("picker keys: Left/Right and Shift+Left/Right on an option or the button never seek or skip", () => {
  const { bar, toggle, options, key } = picker({ open: true });
  const { p, commands } = playingPanel();
  for (const target of [options[1], toggle]) {
    for (const [k, shift] of [["ArrowLeft", false], ["ArrowRight", false], ["ArrowLeft", true], ["ArrowRight", true]]) {
      const ev = key(k, target, shift);
      bar._onPickerKeydown(ev); // the picker's listener first, then the panel's window listener
      p._onKeyDown(ev);
    }
  }
  assert.deepEqual(commands, []);

  // Control: Left outside the picker still seeks.
  p._onKeyDown({ key: "ArrowLeft", shiftKey: false, target: { tagName: "DIV" }, defaultPrevented: false, preventDefault() {}, composedPath: () => [{ tagName: "DIV" }] });
  assert.deepEqual(commands, ["seek"]);
});

test("offline Switch device: opens the picker with focus on the active player, and the arrows work at once", async () => {
  const { bar, toggle, options, focused, key } = picker();
  let clicked = 0;
  toggle.click = () => { clicked++; };
  const { p, commands } = playingPanel({ querySelector: (sel) => (sel === "volumio-top-bar" ? bar : null) });
  let stopped = false;
  p._onOfflineSwitchDevice({ stopPropagation: () => { stopped = true; } });
  assert.equal(stopped, true); // else the top bar's outside-click handler closes the menu
  assert.equal(bar._deviceMenuOpen, true);
  assert.equal(clicked, 0); // not a synthetic click that leaves focus behind
  await settle();
  assert.deepEqual(focused, ["a"]);

  const down = key("ArrowDown", options[0]);
  bar._onPickerKeydown(down);
  p._onKeyDown(down);
  assert.deepEqual(focused, ["a", "b"]);
  assert.deepEqual(commands, []); // not volume down
});

test("offline Switch device without a menu (one player): nothing opens, the click goes on", () => {
  const bar = bare(TopBar, { shadowRoot: { querySelector: () => null } });
  const { p } = playingPanel({ querySelector: () => bar });
  let stopped = false;
  p._onOfflineSwitchDevice({ stopPropagation: () => { stopped = true; } });
  assert.equal(stopped, false);
});
