// The phone app stays open while the player restarts, against Volumio's own files (tests/startup/volumio-standin.cjs).
// Skipped without them: LITGUI_VOLUMIO_DIRS, as in frontend/tests/startup-wait.test.mjs.
// Run: node --test tests/frontend/app-restart.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

globalThis.window ??= { addEventListener() {}, removeEventListener() {}, location: { hostname: "localhost" } };
globalThis.document ??= { visibilityState: "visible", addEventListener() {}, removeEventListener() {}, createTreeWalker: () => ({}) };
const { createAdapter } = await import("../../frontend/src/adapters/index.js");

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, what) => {
  for (let i = 0; i < 600; i++) {
    if (fn()) return;
    await pause(25);
  }
  assert.fail(what);
};
const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, "127.0.0.1", () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

/** Volumio: its port is open at once, MPD is there `mpdAfterMs` later. */
async function volumio(dir, port, mpdAfterMs) {
  const node = ["node.exe", "node"].map((n) => path.join(dir, n)).find((p) => fs.existsSync(p));
  const child = spawn(node, [fileURLToPath(new URL("../startup/volumio-standin.cjs", import.meta.url)), dir, String(port), String(mpdAfterMs)]);
  const player = { out: "", exited: new Promise((r) => child.on("exit", r)), stop: () => child.kill() };
  for (const s of [child.stdout, child.stderr]) s.on("data", (d) => { player.out += d; });
  await until(() => player.out.includes("listening"), "Volumio didn't start");
  return player;
}

for (const dir of (process.env.LITGUI_VOLUMIO_DIRS || "").split(";").filter(Boolean)) {
  test(`${path.basename(dir)}: the app connects again by itself and Volumio lives through its first requests`, async (t) => {
    const port = await freePort();
    let player = await volumio(dir, port, 0);
    t.after(() => player.stop());
    await until(() => player.out.includes("mpd ready"), "no MPD");
    const cached = async () => null;
    const adapter = createAdapter("app");
    const sent = [];
    const litnet = {
      openSocket: () => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=3&transport=websocket`);
        const send = socket.send.bind(socket);
        socket.send = (text) => { sent.push([player.out.includes("mpd ready"), text]); send(text); };
        return socket;
      },
      artBase: () => "https://localhost/_litnet/art/a", onPlayers: () => () => {}, look() {},
    };
    // As the panel does with every connection: what is on screen is read again (volumio-panel.js _connectApp).
    const pages = [];
    adapter.onConnected = () => pages.push(adapter.call("favorites_list"), adapter.call("browse", { uri: "tidal://x" }));
    await adapter.connect({ litnet, playerId: "a", anchor: "a", cache: { last: cached, page: cached, putLast() {}, putPage() {}, dropPages: cached } });
    assert.equal((await pages[0]).response.items.length, 3);
    await pages[1];

    pages.length = 0;
    player.stop();
    await player.exited;
    player = await volumio(dir, port, 8000); // the app is back about 5 s later: MPD isn't yet
    await until(() => pages.length === 2, "the app didn't connect again");
    assert.ok(!player.out.includes("mpd ready"), "it was there before MPD");
    const [favourites, tidal] = await Promise.all(pages);
    assert.equal(favourites.response.items.length, 3);
    assert.equal(tidal.response.navigation.lists[0].items.length, 3);
    await pause(700); // Volumio looks up the songs after its answer
    assert.ok(!player.out.includes("FATAL"), player.out);
    assert.deepEqual(sent.filter(([ready, text]) => !ready && text.includes("browseLibrary")), []);
    await adapter.disconnect();
  });
}
