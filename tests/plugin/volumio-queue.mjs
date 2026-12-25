// Volumio's queue behind the plugin's real wrapper (plugin/index.js _aiVolumio), for the placement
// tests. The model below follows app/statemachine.js, app/playqueue.js and app/randomqueue.js of
// Volumio 3 (volumio/Volumio2 buster/master da4bc5e) and Volumio 4 (volumio/volumio3-backend master
// 1277c28), which agree on everything modelled here.
// To run the same tests over the stock files instead:
//   LITGUI_VOLUMIO_APP=<dir with statemachine.js, playqueue.js, randomqueue.js>
//   LITGUI_PLUGIN_DEPS=<dir with node_modules/kew>
import Module, { createRequire } from "node:module";
import path from "node:path";
import { flush, queuedAs } from "./ai-harness.mjs";

const require = createRequire(import.meta.url);
const APP = process.env.LITGUI_VOLUMIO_APP;

/** require() with the given modules replaced while `file` loads. */
function requireWith(file, stubs) {
  const load = Module._load;
  Module._load = (id, ...rest) => (id in stubs ? stubs[id] : load(id, ...rest));
  try {
    return require(file);
  } finally {
    Module._load = load;
  }
}
const Controller = requireWith("../../plugin/index.js", { express: {}, kew: {} });

const done = (v) => Promise.resolve(v);

/** randomqueue.js, whole (the shuffle is Underscore's). */
class RandomQueue {
  constructor(sm) { this.stateMachine = sm; this.queueMap = []; this.position = 0; }
  modifyQueueLength(index = 0) {
    const n = this.stateMachine.playQueue.arrayQueue.length;
    if (!index && this.queueMap.length === n) return;
    const rest = Array.from({ length: n }, (_, i) => i).filter((i) => i !== index);
    for (let i = rest.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [rest[i], rest[j]] = [rest[j], rest[i]]; }
    this.queueMap = [index, ...rest];
  }
  next() {
    this.modifyQueueLength();
    this.position++;
    if (this.position > this.queueMap.length - 1) {
      if (this.stateMachine.currentRepeat) this.position = 0;
      else this.queueMap = [];
    }
    const i = this.queueMap[this.position];
    if (i === undefined) this.position = 0;
    return i !== undefined ? i : this.stateMachine.playQueue.arrayQueue.length;
  }
  reset() { this.position = 0; }
}

function modelStateMachine(router) {
  const uris = (list) => list.map((q) => q.uri.replace("music-library", "mnt")).join("");
  const sm = {
    currentStatus: "stop", currentPosition: 0, currentRandom: null, currentRepeat: null, currentConsume: undefined,
    runPlaybackTimer: false, prefetchDone: false, nextRandomIndex: undefined, isVolatile: false, isUpnp: false,
    playQueue: {
      arrayQueue: [],
      async addQueueItems(items) {
        const loaded = (await Promise.all(items.map((it) => router.explodeUriFromService(it.service, it.uri)))).filter(Boolean);
        // songs that already are the end of the queue are not added again
        if (!loaded.length || uris(this.arrayQueue.slice(-loaded.length)) !== uris(loaded)) this.arrayQueue = this.arrayQueue.concat(loaded);
        this.saveQueue();
        router.volumioPushQueue(this.arrayQueue);
        sm.updateTrackBlock();
      },
      removeQueueItem(nIndex) {
        this.arrayQueue.splice(nIndex.value, 1);
        this.saveQueue();
        router.pushToastMessage("success", "removed");
        return router.volumioPushQueue(this.arrayQueue);
      },
      saveQueue() { router.saved.push([...this.arrayQueue]); },
    },
    addQueueItems(items) { return this.playQueue.addQueueItems(items); },
    updateTrackBlock() {},
    pushState() { return router.volumioPushState({ status: this.currentStatus, position: this.currentPosition }); },
    getNextIndex() {
      const last = this.playQueue.arrayQueue.length - 1 === this.currentPosition;
      let i = this.currentPosition + 1;
      if (this.currentRepeat && last) i = 0;
      if (last && this.currentConsume) i = 0;
      if (this.currentRandom) i = this.nextRandomIndex = this.randomQueue.next();
      return i;
    },
    play(index) {
      if (this.currentRandom === true) this.randomQueue.modifyQueueLength(index);
      if (index !== undefined) return this.stop().then(() => { this.currentPosition = index; return this.play(); });
      const track = this.playQueue.arrayQueue[this.currentPosition];
      if (!track) { this.currentPosition = 0; this.randomQueue.reset(); return Promise.reject(new Error("out of the list")); }
      if (this.currentStatus === "stop") {
        this.runPlaybackTimer = true;
        this.prefetchDone = false;
        router.player.clearAddPlayTrack(track);
      }
      return done();
    },
    stop() {
      this.isUpnp = false;
      if (this.currentStatus === "stop") return done();
      this.currentStatus = "stop";
      this.runPlaybackTimer = false;
      this.pushState();
      return done(router.player.stop());
    },
    next() { return this.stop().then(() => { this.currentPosition = this.getNextIndex(); return this.play(); }); },
    removeQueueItem(nIndex) {
      if (this.currentPosition === nIndex.value) this.stop();
      else if (this.currentPosition > nIndex.value) this.currentPosition--;
      return this.playQueue.removeQueueItem(nIndex);
    },
    syncState(s) {
      if (s.status === "play") { this.currentStatus = "play"; return; }
      if (this.currentStatus !== "play") return;
      // the song ended
      if (this.playQueue.arrayQueue[this.currentPosition]?.service !== "webradio") {
        if (this.currentConsume === true) this.playQueue.removeQueueItem(this.currentPosition); // (a number: takes item 0)
        else if (this.currentRandom === true) this.currentPosition = this.nextRandomIndex || this.randomQueue.next();
        else this.currentPosition++;
      }
      this.currentStatus = "stop";
      if (this.currentPosition >= this.playQueue.arrayQueue.length) {
        this.currentPosition = 0;
        if (this.currentRepeat !== true) { this.runPlaybackTimer = false; return; }
      }
      this.play();
    },
  };
  sm.randomQueue = new RandomQueue(sm);
  return sm;
}

function stockStateMachine(router) {
  const kew = createRequire(path.join(process.env.LITGUI_PLUGIN_DEPS, "x.js"))("kew");
  router.promise = kew.resolve;
  router.volumioretrievevolume = () => kew.resolve({});
  router.executeOnPlugin = (type, name, method) => (method === "saveDeviceInfo" || method === "getConfigParam" ? undefined : kew.resolve({}));
  router.playListManager = { listFavourites: () => kew.resolve({ navigation: { lists: [{ items: [] }] } }) };
  class Cache { get() {} set() {} }
  const fsExtra = { readJson: (p, cb) => cb(new Error("no queue file")), writeJson: (p, queue) => { router.saved.push([...queue]); } };
  const known = new Proxy(router, { get: (o, k) => (k in o ? o[k] : () => undefined) }); // the rest is logging
  // a fresh copy per test
  for (const k of Object.keys(require.cache)) if (k.startsWith(path.resolve(APP))) delete require.cache[k];
  const StateMachine = requireWith(path.resolve(APP, "statemachine.js"), { kew, "fs-extra": fsExtra, "node-cache": Cache });
  // statemachine.js requires playqueue.js when it is constructed
  const load = Module._load;
  Module._load = (id, ...rest) => ({ kew, "fs-extra": fsExtra, "node-cache": Cache }[id] ?? load(id, ...rest));
  try {
    const sm = new StateMachine(known);
    sm.logger = known.logger;
    sm.isVolatile = false;
    return sm;
  } finally {
    Module._load = load;
  }
}

/**
 * A Volumio with `queue` ([{uri, service, title, artist, album}]) behind env's plugin; call before
 * env.start(). `playing`: "play" | "pause" | "stop" at `position`.
 *   v.player.log        what reached the player: "play <uri>", "stop", "next <uri>" (prefetch)
 *   v.player.playing    the URI that sounds (or is paused), null when stopped
 *   v.pushed / saved / toasts   queues sent to the clients, written to disk; toasts shown
 *   v.unloadable        URIs Volumio can't load;  v.hold  a promise the add waits for
 */
export async function volumioQueue(env, { queue = [], position = 0, playing = queue.length ? "play" : "stop" } = {}) {
  const v = { pushed: [], saved: [], toasts: [], unloadable: new Set(), hold: null };
  const loaded = new Map(); // uri as sent -> the queue item
  const player = v.player = {
    log: [], playing: null, queued: null,
    clearAddPlayTrack(track) {
      player.log.push(`play ${track.uri}`);
      Object.assign(player, { playing: track.uri, queued: null });
      v.sm.syncState({ status: "play", seek: 0, duration: 200 }, track.service);
    },
    resume() { player.log.push("resume"); },
    stop() { player.log.push("stop"); Object.assign(player, { playing: null, queued: null }); return router.promise(); },
    prefetch(track) { player.log.push(`next ${track.uri}`); player.queued = track.uri; },
  };
  const router = v.router = {
    promise: done,
    player,
    saved: v.saved,
    logger: { info() {}, warn() {}, error() {}, verbose() {} },
    pluginManager: { getPlugin: () => player },
    serviceStop: () => player.stop(),
    pushToastMessage: (type, title) => { v.toasts.push(title); },
    volumioPushQueue: (q) => { v.pushed.push({ queue: q.map((x) => x.uri), position: v.sm.currentPosition }); return router.promise(); },
    volumioPushState: (s) => { v.state = s; return router.promise(); },
    explodeUriFromService(service, uri) {
      const it = loaded.get(uri);
      return router.promise(v.unloadable.has(uri) ? undefined : { uri: queuedAs({ uri, service }).uri, service, name: it?.title, artist: it?.artist, album: it?.album, duration: 200 });
    },
    addQueueItems(items) {
      for (const it of items) loaded.set(it.uri, it);
      return v.hold ? v.hold.then(() => v.sm.addQueueItems(items)) : v.sm.addQueueItems(items);
    },
  };
  const sm = v.sm = APP ? stockStateMachine(router) : modelStateMachine(router);
  router.stateMachine = sm;
  await flush(2); // (the stock constructor resets its state in a promise)
  sm.playQueue.arrayQueue = queue.map((q) => ({ duration: 200, ...q, name: q.title, uri: queuedAs(q).uri }));
  sm.currentPosition = position;
  if (playing !== "stop") {
    sm.play();
    if (playing === "pause") { sm.currentStatus = "pause"; sm.runPlaybackTimer = false; }
  }
  await flush(2);
  v.uris = () => sm.playQueue.arrayQueue.map((q) => q.uri);
  v.reset = () => { player.log.length = v.pushed.length = v.saved.length = v.toasts.length = 0; };
  /** The song's last 5 seconds: Volumio hands the next one to the player. */
  v.prefetch = () => {
    if (APP) {
      Object.assign(sm, { askedForPrefetch: false, playbackStart: Date.now(), currentSongDuration: 200000, currentSeek: 196000 });
      return sm.increasePlaybackTimer();
    }
    const next = sm.playQueue.arrayQueue[sm.getNextIndex()];
    sm.prefetchDone = true;
    player.prefetch(next);
  };
  /** The song ends: a prefetched one follows without a gap, else Volumio starts the next. */
  v.songEnds = () => {
    if (!sm.prefetchDone) return sm.syncState({ status: "stop" }, sm.playQueue.arrayQueue[sm.currentPosition].service);
    Object.assign(player, { playing: player.queued, queued: null });
    if (APP) {
      Object.assign(sm, { playbackStart: Date.now(), currentSeek: 199900 });
      return sm.increasePlaybackTimer();
    }
    sm.currentPosition = sm.currentRandom ? sm.nextRandomIndex : sm.getNextIndex();
    sm.nextRandomIndex = undefined;
    sm.prefetchDone = false;
  };
  const controller = new Controller({ coreCommand: router, logger: router.logger });
  const { search, browse } = env.volumio;
  Object.assign(env.volumio, controller._aiVolumio(), { search, browse });
  const cleanup = env.cleanup;
  env.cleanup = () => { sm.runPlaybackTimer = false; cleanup(); };
  v.reset();
  return v;
}

/** Runs a placement to its answer, a poll at a time. */
export async function settled(env, p) {
  let out;
  p.then((r) => { out = r; });
  for (let i = 0; i < 40 && !out; i++) await env.advance(250);
  if (!out) throw new Error("the placement never answered");
  return out;
}
