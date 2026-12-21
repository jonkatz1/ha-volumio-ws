// HA panel: an offline active device shows an offline state, not the
// loading skeleton. Lightweight render check: lit's Node build loads the
// panel; methods run on a bare prototype instance and the template result
// is flattened to text. Run: node --test frontend/tests
import { test } from "node:test";
import assert from "node:assert/strict";
import "../src/volumio-panel.js";
import { A, B, bare } from "./helpers/fake-hass.mjs";

const Panel = customElements.get("volumio-panel");

function haPanel({ devices, active, state, shadowRoot = null }) {
  return bare(Panel, {
    shadowRoot,
    _mode: "ha",
    _activeView: "now-playing",
    _searchQuery: "",
    _devices: devices,
    _activeDeviceId: active?.config_entry_id || "",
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

test("Switch device opens the top bar's player menu (desktop and mobile top bars both have it)", () => {
  const clicks = [];
  let expanded = "false";
  const toggle = { getAttribute: () => expanded, click: () => clicks.push("toggle") };
  const topBar = { shadowRoot: { querySelector: (sel) => (sel === ".device-selector .device-toggle" ? toggle : null) } };
  const p = haPanel({
    devices: [A, B],
    active: A,
    state: "unavailable",
    shadowRoot: { querySelector: (sel) => (sel === "volumio-top-bar" ? topBar : null) },
  });
  let stopped = false;
  p._onOfflineSwitchDevice({ stopPropagation: () => { stopped = true; } });
  assert.deepEqual(clicks, ["toggle"]);
  assert.equal(stopped, true); // else the top bar's outside-click handler closes the menu

  expanded = "true"; // already open: not toggled shut
  p._onOfflineSwitchDevice({ stopPropagation() {} });
  assert.deepEqual(clicks, ["toggle"]);
});
