/**
 * Offline cache of the phone app (P9-DESIGN §6): what the panel shows before the player answers and
 * while it can't be reached. Per player (Volumio UUID):
 *   - pages (browse, playlists, favourites, search, sources): 7-day TTL, 20 MB together, the least
 *     recently used go first;
 *   - the last state and the last queue: overwritten on every push, no TTL, outside the 20 MB, at
 *     most 2 MB each (a larger one is not kept).
 * Everything here is best effort: a storage failure reads as "not cached".
 *
 * The store (IndexedDB in the app, a Map in tests) keeps two records per entry: its meta
 * { k, player, key, at, used, size, last } and its JSON as UTF-8 bytes (what `size` counts).
 */

export const PAGE_TTL_MS = 7 * 24 * 3600 * 1000;
export const PAGES_MAX_BYTES = 20 * 1024 * 1024;
export const LAST_MAX_BYTES = 2 * 1024 * 1024;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const id = (player, key) => `${player}\n${key}`;

export class AppCache {
  constructor(store = new IdbStore(), { maxBytes = PAGES_MAX_BYTES } = {}) {
    this._store = store;
    this._maxBytes = maxBytes;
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

  putLast(player, what, value) {
    return this._write(player, `last:${what}`, value, true);
  }

  /** Forget a player's pages whose key starts with one of `prefixes`. */
  dropPages(player, prefixes) {
    return this._delete((m) => !m.last && m.player === player && prefixes.some((p) => m.key.startsWith(p)));
  }

  clearPlayer(player) {
    return this._delete((m) => m.player === player);
  }

  clear() {
    return this._delete(() => true);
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
      if (!meta.last) {
        meta.used = Date.now();
        this._store.touch(meta).catch(() => {});
      }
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
      if (!last) await this._evict(metas);
    } catch {
      // best effort
    }
  }

  async _evict(metas) {
    const pages = [...metas.values()].filter((m) => !m.last);
    let total = pages.reduce((n, m) => n + m.size, 0);
    if (total <= this._maxBytes) return;
    pages.sort((a, b) => a.used - b.used);
    const gone = [];
    for (const m of pages) {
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
      const req = indexedDB.open("litgui-cache", 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore("meta", { keyPath: "k" });
        req.result.createObjectStore("bytes");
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
