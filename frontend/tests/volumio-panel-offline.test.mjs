// HA panel: an offline active device shows an offline state, not the
// loading skeleton. Lightweight render check: lit's Node build loads the
// panel; methods run on a bare prototype instance and the template result
// is flattened to text. Run: node --test frontend/tests
import { test } from "node:test";
import assert from "node:assert/strict";
import "../src/volumio-panel.js";

const Panel = customElements.get("volumio-panel");

const A = { config_entry_id: "a", name: "Office", entity_id: "media_player.office" };
const B = { config_entry_id: "b", name: "Living Room", entity_id: "media_player.living_room" };

// Bare instance (no constructor, no Lit lifecycle): own data properties
// shadow the reactive accessors.
function panel(fields) {
  const p = Object.create(Panel.prototype);
  for (const [k, v] of Object.entries(fields)) {
    Object.defineProperty(p, k, { value: v, writable: true, configurable: true });
  }
  return p;
}

function haPanel({ devices, active, state, shadowRoot = null }) {
  return panel({
    shadowRoot,
    _mode: "ha",
    _activeView: "now-playing",
    _searchQuery: "",
    _devices: devices,
    _activeDeviceId: active?.config_entry_id || "",
    _offlinePickerOpen: false,
    _isFavorite: false,
    _adapter: {
      stale: false,
      getActiveDevice: () => active,
      getVolumioUrl: () => "",
    },
    _state: { state, title: "", artist: "", album: "", source: "" },
  });
}

// TemplateResult → text (attribute/event bindings come out as their value or "").
function flatten(v) {
  if (v == null || v === false || typeof v === "function") return "";
  if (Array.isArray(v)) return v.map(flatten).join("");
  if (v.strings && v.values) {
    return v.strings.reduce((out, s, i) => out + s + (i < v.values.length ? flatten(v.values[i]) : ""), "");
  }
  return typeof v === "object" ? "" : String(v);
}

const center = (p) => flatten(p._renderCenterContent(p._state, null, ""));

test("offline active device with another device: offline state with Switch device, no skeleton", () => {
  const out = center(haPanel({ devices: [A, B], active: A, state: "unavailable" }));
  assert.match(out, /class="device-offline"/);
  assert.match(out, /Office is offline/);
  assert.match(out, /Switch device/);
  assert.doesNotMatch(out, /volumio-now-playing/);
});

test("offline only device: offline state without Switch device; before the device list loads: the loading skeleton", () => {
  const out = center(haPanel({ devices: [A], active: A, state: "unavailable" }));
  assert.match(out, /Office is offline/);
  assert.doesNotMatch(out, /Switch device/);

  const loading = center(haPanel({ devices: [], active: null, state: "unavailable" }));
  assert.doesNotMatch(loading, /device-offline/);
  assert.match(loading, /volumio-now-playing/);
});

test("Switch device opens the top bar's device menu, or lists devices inline without one", () => {
  const clicks = [];
  const toggle = { getAttribute: () => "false", click: () => clicks.push("toggle") };
  const topBar = { shadowRoot: { querySelector: (sel) => (sel === ".device-selector .icon-btn" ? toggle : null) } };
  const desktop = haPanel({
    devices: [A, B],
    active: A,
    state: "unavailable",
    shadowRoot: { querySelector: (sel) => (sel === "volumio-top-bar" ? topBar : null) },
  });
  let stopped = false;
  desktop._onOfflineSwitchDevice({ stopPropagation: () => { stopped = true; } });
  assert.deepEqual(clicks, ["toggle"]);
  assert.equal(stopped, true); // else the top bar's outside-click handler closes the menu

  // Mobile top bar has no device menu.
  const mobile = haPanel({
    devices: [A, B],
    active: A,
    state: "unavailable",
    shadowRoot: { querySelector: () => ({ shadowRoot: { querySelector: () => null } }) },
  });
  mobile._onOfflineSwitchDevice({ stopPropagation() {} });
  assert.equal(mobile._offlinePickerOpen, true);
  assert.match(center(mobile), /Living Room/);
});
