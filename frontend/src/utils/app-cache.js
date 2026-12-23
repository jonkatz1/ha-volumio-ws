/**
 * Offline cache of the phone app (P9-DESIGN §6): what the panel shows before the player answers and
 * while it can't be reached. Per player (Volumio UUID):
 *   - pages (browse, playlists, favourites, search, sources): 7-day TTL;
 *   - the last state and the last queue: overwritten on every push, no TTL, at most 2 MB each (a larger
 *     one is not kept).
 * All of it together stays within 20 MB: the least recently used pages go first, then snapshots.
 * Everything here is best effort: a storage failure reads as "not cached".
 *
 * The store (IndexedDB in the app, a Map in tests) keeps two records per entry: its meta
 * { k, player, key, at, used, size, last } and its JSON as UTF-8 bytes (what `size` counts).
 */

export const PAGE_TTL_MS = 7 * 24 * 3600 * 1000;
export const CACHE_MAX_BYTES = 20 * 1024 * 1024;
export const LAST_MAX_BYTES = 2 * 1024 * 1024;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const id = (player, key) => `${player}\n${key}`;

export class AppCache {
  constructor(store = new IdbStore(), { maxBytes = CACHE_MAX_BYTES } = {}) {
    this._store = store;
    this._maxBytes = maxBytes;
    this._pending = new Map(); // k -> the newest snapshot, while an older one is being written
    this._meta = null; // Promise<Map<k, meta>>: the store's metas, read once
  }

  /** A cached page { value, at }, or null (absent or older than the TTL). */
  async page(player, key) {
    const hit = await this._read(id(player, key));
    return hit && Date.now() - hit.at <= PAGE_TTL_MS ? hit : null;
  }

  putPage(player, key, value) {
    return this._write(player, key, value, false);
  }

  /** The last state / queue of a player ({ value, at }), however old, or null. */
  last(player, what) {
    return this._read(id(player, `last:${what}`));
  }

  /** One write at a time per snapshot: of those pushed meanwhile only the newest is kept. */
  async putLast(player, what, value) {
    const k = id(player, `last:${what}`);
    const busy = this._pending.has(k);
    this._pending.set(k, { value });
    if (busy) return;
    for (let next = this._pending.get(k); next; next = this._pending.get(k)) {
      this._pending.set(k, null);
      await this._write(player, `last:${what}`, next.value, true);
    }
    this._pending.delete(k);
  }

  /** Forget a player's pages whose key starts with one of `prefixes`. */
  dropPages(player, prefixes) {
    return this._delete((m) => !m.last && m.player === player && prefixes.some((p) => m.key.startsWith(p)));
  }

  clearPlayer(player) {
    this._skipPending((k) => k.startsWith(id(player, "")));
    return this._delete((m) => m.player === player);
  }

  clear() {
    this._skipPending(() => true);
    return this._delete(() => true);
  }

  /** A snapshot still waiting to be written is from before the clear. */
  _skipPending(match) {
    for (const k of this._pending.keys()) if (match(k)) this._pending.set(k, null);
  }

  _metas() {
    this._meta ??= this._store.metas().then((list) => new Map(list.map((m) => [m.k, m])));
    return this._meta;
  }

  async _read(k) {
    try {
      const meta = (await this._metas()).get(k);
      if (!meta) return null;
      const bytes = await this._store.bytes(k);
      if (bytes === undefined) return null;
      meta.used = Date.now();
      this._store.touch(meta).catch(() => {});
      return { value: JSON.parse(decoder.decode(bytes)), at: meta.at };
    } catch {
      return null;
    }
  }

  async _write(player, key, value, last) {
    try {
      const metas = await this._metas();
      const bytes = encoder.encode(JSON.stringify(value));
      const at = Date.now();
      const meta = { k: id(player, key), player, key, at, used: at, size: bytes.length, last };
      if (meta.size > (last ? LAST_MAX_BYTES : this._maxBytes)) {
        // Nor is the older copy: it would pass for the latest.
        if (metas.delete(meta.k)) await this._store.delete([meta.k]);
        return;
      }
      metas.set(meta.k, meta);
      await this._store.put(meta, bytes);
      await this._evict(metas, meta);
    } catch {
      // best effort
    }
  }

  /** Down to the limit: pages first, then the states and queues of players not used for longest. */
  async _evict(metas, latest) {
    let total = 0;
    for (const m of metas.values()) total += m.size;
    if (total <= this._maxBytes) return;
    const order = [...metas.values()].filter((m) => m !== latest).sort((a, b) => a.last - b.last || a.used - b.used);
    const gone = [];
    for (const m of order) {
      if (total <= this._maxBytes) break;
      total -= m.size;
      gone.push(m.k);
      metas.delete(m.k);
    }
    await this._store.delete(gone);
  }

  async _delete(match) {
    try {
      const metas = await this._metas();
      const gone = [...metas.values()].filter(match).map((m) => m.k);
      for (const k of gone) metas.delete(k);
      if (gone.length) await this._store.delete(gone);
    } catch {
      // best effort
    }
  }
}

/** The app's store: one IndexedDB database, metas and contents side by side. */
export class IdbStore {
  _db() {
    this._opening ??= new Promise((resolve, reject) => {
      const req = indexedDB.open("litgui-cache", 2);
      req.onupgradeneeded = () => {
        // It is only a cache: another version's content is dropped, not converted.
        const db = req.result;
        for (const name of [...db.objectStoreNames]) db.deleteObjectStore(name);
        db.createObjectStore("meta", { keyPath: "k" });
        db.createObjectStore("bytes");
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return this._opening;
  }

  /** Run `fn(meta, bytes)` in one transaction; resolves its request's result once committed. */
  async _tx(mode, fn) {
    const db = await this._db();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(["meta", "bytes"], mode);
      const req = fn(tx.objectStore("meta"), tx.objectStore("bytes"));
      tx.oncomplete = () => resolve(req?.result);
      tx.onabort = tx.onerror = () => reject(tx.error);
    });
  }

  metas() {
    return this._tx("readonly", (meta) => meta.getAll());
  }

  bytes(k) {
    return this._tx("readonly", (_meta, bytes) => bytes.get(k));
  }

  touch(m) {
    return this._tx("readwrite", (meta) => meta.put(m));
  }

  put(m, content) {
    return this._tx("readwrite", (meta, bytes) => {
      meta.put(m);
      return bytes.put(content, m.k);
    });
  }

  delete(keys) {
    return this._tx("readwrite", (meta, bytes) => {
      for (const k of keys) {
        meta.delete(k);
        bytes.delete(k);
      }
    });
  }
}
