// Settings, "AI playlists": which sources are shown, what a switch sends, and nothing at all while AI is off.
// Run: npm test   (in frontend/)
import { test } from "node:test";
import assert from "node:assert/strict";
import { bare } from "./helpers/fake-hass.mjs";

globalThis.window ??= { location: { hostname: "player", port: "7777", search: "" }, innerWidth: 1200, addEventListener() {}, removeEventListener() {} };
await import("../src/volumio-panel.js");
const { sourceRows } = await import("../src/utils/ai-sources.js");
const { aiSourcesLink } = await import("../src/utils/cloud-labels.js");

const Panel = customElements.get("volumio-panel");
const Settings = customElements.get("volumio-settings-panel");
const ID = "0b6f6a0e-3c1a-4c8e-9a43-0d6a1f0c2b11";
const ALL = ["mpd", "qobuz", "tidal"];
const gens = { epoch: "e", consentGen: 2 };
const spell = (v) => (Array.isArray(v) ? v.map(spell).join("") : v?.strings ? v.strings.reduce((o, x, i) => o + x + spell(v.values[i]), "") : ["string", "number"].includes(typeof v) ? String(v) : "");
const shown = (props) => { const s = new Settings(); Object.assign(s, props); return spell(s.render()); };

/** The cloud player's Settings over a player that answers `answer(body)`. */
async function page(answer, { mode = "cloud", view = "settings" } = {}) {
  const sent = [], said = [];
  const p = bare(Panel, { _mode: mode, _activeView: view, _aiStatus: null, _aiAsking: false, _aiSourcesBusy: false, _aiChanges: 0, _aiSourcesShown: false, _queue: [], _showToast: (m) => said.push(m),
    _adapter: { aiRequest: async (body) => { sent.push(body); return answer(body, sent.length); } } });
  p._syncAiSources();
  await new Promise((r) => setTimeout(r));
  return { p, sent, said, set: (id, on) => p._onAiSource({ detail: { id, on } }), rows: () => sourceRows(p._aiStatus) };
}
const ok = (on, more) => ({ status: 200, body: { gens, sources: { has: ALL, on }, serverOff: [], ...more } });

test("no group while AI is off, on Volumio 3, on an older player, or in Home Assistant", async () => {
  for (const answer of [{ status: 200, body: { enabled: false, reason: "ai_not_ready" } }, { status: 503, body: { error: "ai_not_ready" } }, { status: 502, body: null }, { status: 200, body: { gens } }]) {
    const { rows } = await page(() => answer);
    assert.equal(rows(), null);
  }
  assert.equal((await page(() => { throw new Error("offline"); })).rows(), null);
  for (const mode of ["volumio", "ha"]) assert.equal((await page(() => ok(ALL), { mode })).sent.length, 0, mode);
  for (const status of [null, { ai: false, deviceId: ID, apiBase: "https://litgui.com" }, { state: "unsupported" }]) assert.equal(aiSourcesLink(status), null);
  for (const standalone of [true, false]) assert.doesNotMatch(shown({ standalone, aiSources: null, aiSourcesLink: null }), /AI playlists/);
});

test("only what the player has; what LitGUI has off is unavailable, not off; the last usable one can't be switched off", () => {
  const rows = (has, on, serverOff) => sourceRows({ sources: { has, on }, serverOff });
  assert.deepEqual(rows(["mpd", "tidal"], ["mpd", "tidal"]).map((r) => r.name), ["My music", "Tidal"]);
  assert.deepEqual(rows(ALL, ["mpd", "qobuz"], ["qobuz"]).map(({ on, available, last }) => [on, available, last]), [[true, true, true], [true, false, false], [false, true, false]]);
  assert.deepEqual(rows(ALL, ["tidal"]).map((r) => r.last), [false, false, true]);
  assert.deepEqual(rows(ALL, []).map((r) => r.last), [false, false, false], "none left: any can be switched on");
  const text = shown({ aiSources: rows(ALL, ["mpd", "qobuz"], ["qobuz"]) });
  assert.match(text, /AI playlists.*Sources.*My music.*One source stays on.*Qobuz.*Not available right now.*Tidal/s);
});

test("a switch sends the new choice and what was shown, and shows what the player answers", async () => {
  const { sent, said, set, rows } = await page((body) => (body.op === "status" ? ok(ALL) : { status: 200, body: { sources: { has: ALL, on: body.sources }, gens } }));
  await set("tidal", false);
  assert.deepEqual(sent[1], { op: "sources", sources: ["mpd", "qobuz"], was: ALL, expect: gens });
  assert.deepEqual(rows().map((r) => r.on), [true, true, false]);
  await set("tidal", true);
  assert.deepEqual([sent[2].sources, sent[2].was], [ALL, ["mpd", "qobuz"]]);
  assert.deepEqual(said, []);
});

test("changed on another page: this one shows that and says so; a lost answer is looked up", async () => {
  let on = ALL;
  const { said, set, rows } = await page((body) => {
    if (body.op === "status") return ok(on);
    on = ["mpd"];
    return { status: 409, body: { error: "state_changed" } };
  });
  await set("tidal", false);
  assert.deepEqual([rows().map((r) => r.on), said], [[true, false, false], []], "it is off, as asked");
  await set("qobuz", true);
  assert.deepEqual([rows().map((r) => r.on), said.length], [[true, false, false], 1]);
  let stored = ALL;
  const lost = await page((body) => { if (body.op === "status") return ok(stored); stored = body.sources; throw new Error("lost"); });
  await lost.set("mpd", false);
  assert.deepEqual([lost.rows().map((r) => r.on), lost.said], [[false, true, true], []]);
});

test("the player's own page only shows the way: this player's Settings in the cloud player", () => {
  const link = aiSourcesLink({ ai: true, deviceId: ID, apiBase: "https://litgui.com" });
  assert.deepEqual([...new URL(link.href).searchParams], [["device", ID], ["path", "/?ai=sources"]]);
  assert.match(shown({ standalone: true, aiSources: null, aiSourcesLink: link }), /Choose sources/);
  assert.equal(aiSourcesLink({ ai: true, deviceId: ID, apiBase: "https://evil.example" }).href, undefined);
  const saved = { window: globalThis.window, history: globalThis.history };
  globalThis.window = { ...saved.window, location: { href: `https://${ID}.litgui.app/?ai=sources` } };
  globalThis.history = { state: null, replaceState() {} };
  try {
    assert.equal(bare(Panel, {})._takeAiParam(), "sources");
  } finally {
    Object.assign(globalThis, saved);
  }
});

test("the cloud player's AI button: only once the player and LitGUI say AI is available, and it follows a change by itself", async () => {
  let answer = () => ({ status: 200, body: { enabled: false, reason: "ai_not_ready" } });
  const { p } = await page(() => answer(), { view: "now-playing" });
  Object.assign(p._adapter, { getState: () => ({}), getVolumioUrl: () => "" });
  const button = () => spell(p._renderQueuePanel()).includes('title="AI playlists"');
  assert.equal(button(), false, "not known yet");
  await p._askAi();
  assert.equal(button(), false, "off");
  answer = () => { throw new Error("offline"); };
  await p._askAi();
  assert.equal(button(), false, "still not known");
  answer = () => ok(ALL);
  await p._askAi();
  assert.equal(button(), true, "LitGUI opened it");
  for (const passing of [() => { throw new Error("offline"); }, () => ({ status: 502, body: { error: "device_unreachable" } }), () => ({ status: 429, body: { error: "rate_limited" } })]) {
    answer = passing;
    await p._askAi();
    assert.equal(button(), true, "a passing fault");
  }
  for (const off of [{ status: 503, body: { error: "ai_not_ready" } }, { status: 200, body: { enabled: false, reason: "ai_not_ready" } }]) {
    answer = () => ok(ALL);
    await p._askAi();
    answer = () => off;
    await p._askAi();
    assert.equal(button(), false, "LitGUI closed it");
  }
});

test("the terms show the sources in use: a choice that was lost with them is seen before agreeing", async () => {
  const Sheet = customElements.get("litgui-ai-sheet");
  const terms = (status) => spell(bare(Sheet, { open: true, mode: "cloud", _menu: false, _session: { view: "disclosure", status, message: "", busy: false } }).render());
  const s = { gens, sources: { has: ALL, on: ["mpd", "qobuz"] }, serverOff: ["qobuz"] };
  assert.match(terms(s), /Sources in use: My music\. You can change them in Settings/);
  assert.match(terms({ ...s, sources: { has: ALL, on: ALL }, serverOff: [] }), /Sources in use: My music, Qobuz, Tidal\./);
  assert.doesNotMatch(terms({ gens }), /Sources in use/, "a player that doesn't say");
});

test("in the background and in Settings the page never asks for the track that is playing; the AI window does", async () => {
  const { p, sent, set } = await page((body) => (body.op === "status" ? ok(ALL) : { status: 409, body: { error: "state_changed" } }));
  await p._askAi();
  await set("tidal", false); // refused: what the player has is read again
  const asked = sent.filter((b) => b.op === "status");
  assert.equal(asked.length, 3);
  for (const b of asked) assert.deepEqual(b, { op: "status", brief: true });
  const opened = [];
  const sheet = bare(customElements.get("litgui-ai-sheet"), { open: true, mode: "cloud", track: null, card: null, needsLink: null, _session: null, _tick: 0, _menu: false,
    adapter: { aiRequest: async (b) => { opened.push(b); return ok(ALL); } } });
  sheet.updated(new Map([["open", false]]));
  await new Promise((r) => setTimeout(r));
  sheet.disconnectedCallback();
  assert.deepEqual(opened, [{ op: "status" }]);
});

test("a status asked for before a switch, whenever its answer comes, doesn't undo the switch on the page", async () => {
  for (const late of ["during", "after"]) {
    const held = [];
    let hold = false;
    const { p, set, rows } = await page((body) => {
      if (body.op !== "status") {
        if (late === "during") held.shift()(ok(ALL));
        return { status: 200, body: { gens, sources: { has: ALL, on: body.sources } } };
      }
      return hold ? new Promise((r) => held.push(r)) : ok(ALL);
    });
    hold = true;
    const asked = p._askAi();
    await set("tidal", false);
    if (late === "after") held.shift()(ok(ALL));
    await asked;
    assert.deepEqual(rows().map((r) => r.on), [true, true, false], late);
    hold = false;
    await p._askAi();
    assert.deepEqual(rows().map((r) => r.on), [true, true, true], "the next one counts");
  }
});
