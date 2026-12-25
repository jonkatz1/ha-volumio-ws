"use strict";
/**
 * Volumio's own websocket, music library, play queue, playlist and MPD plugin files, wired together
 * as at boot: the port is open first, the MPD plugin connects `mpdAfterMs` later. A fake MPD answers.
 * Volumio's files are not in this repository. LITGUI_VOLUMIO_DIR has app/ (copied from a player's
 * /volumio) and node_modules/ with the versions that player has.
 *
 *   node volumio-standin.cjs <volumio dir> <port> <mpdAfterMs>
 * Prints "listening", "mpd ready", and "FATAL <error>" before it exits as Volumio does.
 */
const path = require("path"), net = require("net"), http = require("http"), fs = require("fs"), os = require("os");
const [, , dir, port, mpdAfterMs] = process.argv;
const load = (p) => require(path.join(dir, p));

// winston is only for the log files, and its newest parts need a newer node than Volumio 3 has;
// moment only for the player's other pages.
const Module = require("module"), moduleLoad = Module._load;
Module._load = function (name, ...rest) { return name === "winston" || name === "moment" ? {} : moduleLoad.call(this, name, ...rest); };

process.on("uncaughtException", (e) => {
  console.log(`FATAL ${e.message} | ${String(e.stack).split("\n")[1].trim()}`);
  process.exit(1); // as Volumio's index.js
});

// MPD: greets, finds one song for every question.
const mpd = net.createServer((s) => {
  s.on("error", () => {});
  s.write("OK MPD 0.23.0\n");
  s.on("data", (d) => {
    for (const line of String(d).split("\n").filter(Boolean)) {
      if (line === "idle") s.idle = true;
      else if (line === "noidle") { if (s.idle) s.write("OK\n"); s.idle = false; }
      else if (line.startsWith("count")) s.write("Artist: A\nsongs: 1\nplaytime: 60\nOK\n");
      else if (line.startsWith("list")) s.write("Album: B\nOK\n");
      else s.write("file: USB/a.flac\nTitle: a\nArtist: A\nAlbum: B\nTime: 60\nOK\n");
    }
  });
});
const connect = net.connect;
net.connect = (to, cb) => (to === "/run/mpd/socket" ? connect({ port: mpd.address().port, host: "127.0.0.1" }, cb) : connect(to, cb));

// The songs are there, as on a mounted NAS or stick.
const statSync = fs.statSync;
fs.statSync = (p, ...rest) => (String(p).startsWith("/mnt/") ? { isDirectory: () => !/\.flac$/.test(p), isFile: () => /\.flac$/.test(p) } : statSync(p, ...rest));

const data = fs.mkdtempSync(path.join(os.tmpdir(), "volumio-standin-"));
const songs = [1, 2, 3].map((n) => ({ service: "mpd", uri: `mnt/NAS/Music/${n}.flac`, title: `Song ${n}` }));
for (const d of ["favourites", "playlist"]) fs.mkdirSync(path.join(data, d));
fs.writeFileSync(path.join(data, "favourites/favourites"), JSON.stringify(songs));
fs.writeFileSync(path.join(data, "playlist/mine"), JSON.stringify(songs));

const logger = { info() {}, debug() {}, warn() {}, verbose() {}, error: (m) => process.env.STANDIN_LOG && console.log("error:", m) };
const resolved = (v) => load("node_modules/kew").resolve(v);
const make = (file, fields) => Object.assign(Object.create(load(file).prototype), fields);
const plugins = {
  my_music: { getDisabledSources: () => [] },
  // a streaming service: answers without MPD
  tidal: { handleBrowseUri: () => resolved({ navigation: { lists: [{ items: songs.map((s) => ({ ...s, type: "song" })) }] } }) },
};
const core = make("app/index.js", {
  logger, callbacks: [], pluginsRestEndpoints: [], sharedVars: { get: (k) => k === "selective_search" },
  pluginManager: { getPlugin: (_type, name) => plugins[name] },
  getI18nString: (s) => s, pushConsoleMessage() {}, pushToastMessage() {}, broadcastMessage() {},
  volumioGetState: () => ({ status: "stop", position: 0, uri: songs[0].uri, title: "Song 1", service: "mpd" }),
  volumioPushState: resolved, volumioPushQueue: resolved, volumeControl: { alsavolume: resolved },
});
core.musicLibrary = new (load("app/musiclibrary.js"))(core);
core.musicLibrary.browseSources.push({ name: "TIDAL", uri: "tidal://", plugin_type: "music_service", plugin_name: "tidal" });
core.playListManager = make("app/playlistManager.js", {
  commandRouter: core, logger, playlistFolder: `${data}/playlist/`, favouritesPlaylistFolder: `${data}/favourites/`,
});
const sm = make("app/statemachine.js", { commandRouter: core, logger, currentPosition: 0, currentStatus: "stop", volatileState: {}, consumeState: {} });
sm.playQueue = make("app/playqueue.js", {
  commandRouter: core, stateMachine: sm, logger, arrayQueue: [], preloadQueue: [], cache: new (load("node_modules/node-cache"))(),
});
core.stateMachine = sm;
plugins.mpd = new (load("app/plugins/music_service/mpd/index.js"))({ coreCommand: core, logger, configManager: {} });
plugins.mpd.config.get = () => undefined;

const rest = new (load("app/plugins/user_interface/rest_api/browse.js"))({ coreCommand: core, logger });
const server = http.createServer((q, r) => {
  const { pathname, searchParams } = new URL(q.url, "http://player");
  if (pathname !== "/api/v1/search") return r.end();
  r.setHeader("Content-Type", "application/json");
  rest.listingSearch({ query: Object.fromEntries(searchParams) }, { json: (o) => r.end(JSON.stringify(o)) });
});
const ws = new (load("app/plugins/user_interface/websocket/index.js"))({ coreCommand: core, logger, websocketServer: server, configManager: {} });
ws.logClientConnection = () => {};
ws.printToastMessage = () => {};

mpd.listen(0, "127.0.0.1", () =>
  server.listen(Number(port), "127.0.0.1", () => {
    console.log("listening");
    setTimeout(() => {
      sm.playQueue.arrayQueue = songs; // read from its file by now
      plugins.mpd.mpdEstablish();
      plugins.mpd.mpdReady.then(() => console.log("mpd ready"));
    }, Number(mpdAfterMs));
  })
);
