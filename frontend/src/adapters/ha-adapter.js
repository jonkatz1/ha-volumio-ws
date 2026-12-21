/**
 * HA Adapter — abstracts Home Assistant communication for the Volumio panel.
 *
 * All hass object access is isolated here. Components interact with this
 * adapter via a clean interface; they never import or reference hass.
 *
 * Multi-device model (issue #38):
 *   On connect the adapter calls volumio_ws/list_devices to learn which
 *   Volumio config entries exist. Each device record carries its
 *   config_entry_id, display name, host/port, volumio_url, and the
 *   media_player entity_id. The adapter persists the user's selection
 *   in localStorage ("volumio-selected-device").
 *
 *   Availability: a device is available when its media_player entity is
 *   in hass.states with a state other than "unavailable". "unknown"
 *   counts as available: the integration's entity never reports it
 *   itself (it reports "off" while disconnected and HA marks it
 *   "unavailable"), so "unknown" only means HA has the entity loaded
 *   without a determined state yet.
 *
 *   Device choice (initial load, refreshDevices and every hass update):
 *   keep the preferred device (the active one, or on first load the
 *   saved one) when it is available or was picked via setDevice this
 *   session; otherwise use the first available device; with none
 *   available, keep the preferred device (or the first one). Automatic
 *   choices never write localStorage, so the saved device is used again
 *   on a later load once it is back online. Only setDevice writes it.
 *
 *   Device listeners get every record with its current `available` flag,
 *   and hear again whenever any device's availability changes (the
 *   player picker's online/offline dots).
 *
 *   The panel reads the device list via getDevices() and switches
 *   devices via setDevice(configEntryId). The adapter unsubscribes the
 *   old queue, applies the new IDs, notifies state and device listeners,
 *   and re-subscribes the queue.
 *
 * Usage:
 *   const adapter = new HAAdapter();
 *   adapter.connect({ hass, panel });        // first load — kicks off async device init
 *   adapter.updateHass(hass);                // every hass change
 *   adapter.onStateChange(cb);               // state diffs
 *   adapter.onQueueChange(cb);               // queue pushes
 *   adapter.onDevicesChange(cb);             // device list / active device changes
 *   const result = await adapter.call("queue_add", { uri: "..." });
 *   await adapter.setDevice(configEntryId);  // switch active device
 *   await adapter.refreshDevices();          // re-pull device list (e.g. after add/remove)
 *   adapter.disconnect();
 */

const SELECTED_DEVICE_STORAGE_KEY = "volumio-selected-device";

// ── State normalization ───────────────────────────────────

function normalizeState(entity, sensorBase, hass) {
  if (!entity) {
    return {
      state: "unavailable",
      title: "",
      artist: "",
      album: "",
      albumArt: "",
      duration: 0,
      position: 0,
      positionUpdatedAt: "",
      volume: 0,
      muted: false,
      shuffle: false,
      repeat: "off",
      source: "",
      uri: "",
      queuePosition: -1,
      volumeEnabled: false,
      bitrate: null,
      // Raw attributes passthrough for anything not yet normalized
      _raw: {},
    };
  }

  const a = entity.attributes || {};
  const supported = a.supported_features || 0;
  const SUPPORT_VOLUME_SET = 4;

  // Quality sensor lookup
  const sensors = {};
  if (sensorBase && hass) {
    const SENSOR_MAP = {
      trackType: "track_type",
      samplerate: "sample_rate",
      bitdepth: "bit_depth",
      channels: "channels",
    };
    for (const [key, suffix] of Object.entries(SENSOR_MAP)) {
      const sensorId = `sensor.${sensorBase}_${suffix}`;
      // Missing sensor (e.g. disabled entity) = no value.
      const value = hass.states?.[sensorId]?.state;
      sensors[key] =
        value != null && value !== "unknown" && value !== "unavailable"
          ? value
          : null;
    }
  }

  return {
    state: entity.state || "unavailable",
    title: a.media_title || "",
    artist: a.media_artist || "",
    album: a.media_album_name || "",
    albumArt: a.entity_picture || "",
    rawAlbumart: a.albumart || "",
    duration: a.media_duration || 0,
    position: a.media_position || 0,
    positionUpdatedAt: a.media_position_updated_at || "",
    volume: a.volume_level != null ? Math.round(a.volume_level * 100) : 0,
    muted: a.is_volume_muted || false,
    shuffle: a.shuffle || false,
    repeat: a.repeat || "off",
    source: a.source || "",
    uri: a.uri || "",
    queuePosition: a.queue_position ?? -1,
    volumeEnabled: !!(supported & SUPPORT_VOLUME_SET),
    bitrate: a.bitrate || null,
    // Quality sensors
    trackType: sensors.trackType || null,
    samplerate: sensors.samplerate || null,
    bitdepth: sensors.bitdepth || null,
    channels: sensors.channels || null,
    // Raw attributes for anything not yet abstracted
    _raw: a,
  };
}

function stateChanged(prev, next) {
  if (!prev || !next) return true;
  // Compare all normalized fields except _raw
  const keys = Object.keys(next).filter((k) => k !== "_raw");
  return keys.some((k) => prev[k] !== next[k]);
}

// ── localStorage helpers (corrupt-data resilient) ─────────

function readSelectedDevice() {
  try {
    return localStorage.getItem(SELECTED_DEVICE_STORAGE_KEY);
  } catch {
    return null;
  }
}

function writeSelectedDevice(configEntryId) {
  try {
    if (configEntryId) {
      localStorage.setItem(SELECTED_DEVICE_STORAGE_KEY, configEntryId);
    } else {
      localStorage.removeItem(SELECTED_DEVICE_STORAGE_KEY);
    }
  } catch {
    // Storage full / disabled — silent; selection just won't persist
  }
}

// ── Adapter class ─────────────────────────────────────────

export class HAAdapter {
  constructor() {
    this._hass = null;
    this._panel = null;
    this._devices = [];
    this._activeDevice = null;
    this._entityId = null;
    this._configEntryId = null;
    this._sensorBase = null;
    this._queueUnsub = null;
    this._lastState = null;
    this._stateListeners = new Set();
    this._queueListeners = new Set();
    this._devicesListeners = new Set();
    this._initInFlight = null;
    // Device the user picked via setDevice this session; never auto-switched away from.
    this._explicitDeviceId = null;
    // Bumped on every queue (un)subscribe: pushes, subscription handles and
    // queue_get responses from a superseded subscription are dropped.
    this._queueGen = 0;
    // Bumped on every device activation (switch or refreshed record).
    this._deviceGen = 0;
    // Availability of each device ("1"/"0" in list order) as last sent to device listeners.
    this._availabilitySent = "";
  }

  // ── Lifecycle ──────────────────────────────────────────────

  /**
   * Initialize adapter with HA connection and panel config.
   * Synchronous: stores hass/panel and kicks off async device discovery.
   * Listeners will fire once devices are loaded.
   */
  connect({ hass, panel }) {
    this._hass = hass;
    this._panel = panel;
    // Fire-and-forget init; returns a promise stored so refreshDevices can await it
    this._initInFlight = this._initDevices();
  }

  /**
   * Update the hass and (optionally) panel reference. Called on every
   * hass or panel property change. Diffs state and only notifies
   * listeners if something Volumio-related changed.
   */
  updateHass(hass, panel) {
    this._hass = hass;
    if (panel !== undefined) this._panel = panel;

    // Live fallback: the active device went offline and another is available.
    if (this._activeDevice) {
      const device = this._chooseDevice(this._activeDevice);
      if (device !== this._activeDevice) {
        this._switchDevice(device);
        return;
      }
    }

    if (this._availabilityKey() !== this._availabilitySent) this._fireDevices();

    const next = this._normalize();
    if (stateChanged(this._lastState, next)) {
      this._lastState = next;
      this._fireState(next);
    }
  }

  /**
   * Clean up subscriptions.
   */
  disconnect() {
    this._unsubscribeQueue();
    this._stateListeners.clear();
    this._queueListeners.clear();
    this._devicesListeners.clear();
  }

  // ── State ──────────────────────────────────────────────────

  /**
   * Get normalized state snapshot. Always normalizes fresh from current
   * hass state to avoid Lit lifecycle timing issues (render() runs
   * before updated(), so a cached value would be one cycle stale).
   */
  getState() {
    return this._normalize();
  }

  /**
   * Get the configured Volumio URL for art resolution.
   * Comes from the active device's record (per-device URL — critical
   * for multi-device deployments where each Volumio has its own host).
   */
  getVolumioUrl() {
    return this._activeDevice?.volumio_url || "";
  }

  /**
   * Get a quality-related sensor value.
   * @param {string} key - One of: trackType, samplerate, bitdepth, channels
   */
  getSensorValue(key) {
    const state = this.getState();
    return state[key] || null;
  }

  /**
   * Check if the adapter has resolved entity + config entry IDs.
   */
  get ready() {
    return !!(this._entityId && this._configEntryId);
  }

  /**
   * Get the entity ID (for components that still need it, e.g. media_player).
   */
  get entityId() {
    return this._entityId;
  }

  /**
   * Changes on every device activation, including a switch back to the
   * same device and a refreshed device record. A reply to a request made
   * under another generation belongs to an earlier activation.
   */
  get deviceGeneration() {
    return this._deviceGen;
  }

  // ── Devices ───────────────────────────────────────────────

  /**
   * Get the current device list. Empty until volumio_ws/list_devices
   * resolves; subscribe via onDevicesChange to be notified.
   */
  getDevices() {
    return this._devices.slice();
  }

  /**
   * Get the active device's config_entry_id, or null if none selected.
   */
  getActiveDeviceId() {
    return this._configEntryId;
  }

  /**
   * Get the full active device record (for name display, host, etc.).
   */
  getActiveDevice() {
    return this._activeDevice;
  }

  /**
   * Switch the active device (explicit user pick). Persists the
   * selection and marks it explicit for this session, so it is kept
   * even while offline. Tears down the old queue subscription, applies
   * the new IDs, notifies state + device listeners, and re-subscribes
   * the queue against the new device.
   */
  async setDevice(configEntryId) {
    const device = this._devices.find(
      (d) => d.config_entry_id === configEntryId
    );
    if (!device) {
      console.warn("[ha-adapter] setDevice: unknown device", configEntryId);
      return;
    }

    this._explicitDeviceId = device.config_entry_id;
    writeSelectedDevice(device.config_entry_id);

    if (device.config_entry_id === this._configEntryId) return;
    await this._switchDevice(device);
  }

  /**
   * Re-fetch the device list (e.g. after a config entry is added or
   * removed). Keeps the active device if it is still listed and either
   * available or explicitly picked; otherwise re-picks by the same rules.
   */
  async refreshDevices() {
    await this._initDevices();
  }

  onDevicesChange(callback) {
    this._devicesListeners.add(callback);
  }

  offDevicesChange(callback) {
    this._devicesListeners.delete(callback);
  }

  // ── Service Calls ─────────────────────────────────────────

  /**
   * Call a volumio_ws service. Handles domain and config_entry_id automatically.
   * @param {string} name - Service name without domain prefix (e.g. "queue_add")
   * @param {object} data - Service data without config_entry_id
   * @param {string} [configEntryId] - Target device; defaults to the active
   *   one. Multi-step commands pass the device they started on.
   * @returns {Promise<object>} Service response
   */
  async call(name, data = {}, configEntryId = this._configEntryId) {
    if (!this._hass || !configEntryId) {
      throw new Error(`Adapter not ready: call(${name})`);
    }
    return await this._hass.connection.sendMessagePromise({
      type: "call_service",
      domain: "volumio_ws",
      service: name,
      service_data: {
        ...data,
        config_entry_id: configEntryId,
      },
      return_response: true,
    });
  }

  /**
   * Contract parity with VolumioAdapter.callMethod — present so the public
   * adapter surface matches across transports. In HA mode this is a guarded
   * no-op: invoking arbitrary Volumio controller/plugin methods over HA's
   * backend is not wired (it would require a dedicated volumio_ws service +
   * coordinator emit, which is a separate, gated contract item). The only
   * caller today (the standalone UI-switch dropdown) is gated to standalone/
   * kiosk mode and never reaches this in HA. Returns the adapter's uniform
   * not-supported failure shape rather than throwing.
   */
  async callMethod(type, endpoint, method /*, data */) {
    console.warn(
      `[ha-adapter] callMethod not supported in HA mode (${endpoint}/${method})`
    );
    return {
      response: { success: false, command: "callMethod", error: "not_supported_in_ha" },
    };
  }

  // ── Playback Commands ─────────────────────────────────────

  async play() {
    await this._mediaPlayerCall("media_play");
  }

  async pause() {
    await this._mediaPlayerCall("media_pause");
  }

  async playPause() {
    const s = this.getState();
    if (s.state === "playing") {
      await this.pause();
    } else {
      await this.play();
    }
  }

  async stop() {
    await this._mediaPlayerCall("media_stop");
  }

  async next() {
    await this._mediaPlayerCall("media_next_track");
  }

  async prev() {
    await this._mediaPlayerCall("media_previous_track");
  }

  async seek(position) {
    await this._mediaPlayerCall("media_seek", { seek_position: position });
  }

  async setVolume(level) {
    if (!this.getState().volumeEnabled) return;
    await this._mediaPlayerCall("set_volume_level", {
      volume_level: level / 100,
    });
  }

  async mute(muted) {
    if (!this.getState().volumeEnabled) return;
    await this._mediaPlayerCall("volume_mute", {
      is_volume_muted: muted,
    });
  }

  async toggleMute() {
    const s = this.getState();
    await this.mute(!s.muted);
  }

  async setShuffle(shuffle) {
    await this._mediaPlayerCall("shuffle_set", { shuffle });
  }

  async setRepeat(repeat) {
    await this._mediaPlayerCall("repeat_set", { repeat });
  }

  // ── Queue Subscription ────────────────────────────────────

  /**
   * Subscribe to queue changes. Callback receives the queue array.
   */
  onQueueChange(callback) {
    this._queueListeners.add(callback);
  }

  /**
   * Unsubscribe from queue changes.
   */
  offQueueChange(callback) {
    this._queueListeners.delete(callback);
  }

  // ── State Subscription ────────────────────────────────────

  /**
   * Subscribe to normalized state changes. Callback receives state object.
   */
  onStateChange(callback) {
    this._stateListeners.add(callback);
  }

  /**
   * Unsubscribe from state changes.
   */
  offStateChange(callback) {
    this._stateListeners.delete(callback);
  }

  // ── Plugin endpoint REST ──────────────────────────────────

  /**
   * Low-level helper for Volumio's POST /api/v1/pluginEndpoint gateway.
   * Returns the inner `data` field on success, or null on any failure
   * (including network errors, non-OK HTTP, and outer success:false).
   * Never throws to caller.
   * @private
   */
  async _fetchPluginEndpoint(endpoint, data) {
    if (!this._configEntryId) return null;
    try {
      const result = await this.call("plugin_endpoint", { endpoint, data });
      const volumioResponse = result?.response;
      // Outer envelope: getSimilarArtists returns {success:false, error:...}
      // on failure; storyArtist/storyAlbum return {success:true, data:{...}}
      // with the inner success flag carrying the real status.
      if (!volumioResponse || volumioResponse.success === false) return null;
      return volumioResponse.data;
    } catch {
      return null;
    }
  }

  /**
   * Fetch artist biography text via metavolumio.storyArtist.
   * @param {string} artistName
   * @returns {Promise<string|null>} Bio text, or null if unavailable.
   */
  async fetchArtistBio(artistName) {
    if (!artistName) return null;
    const data = await this._fetchPluginEndpoint("metavolumio", {
      mode: "storyArtist",
      artist: artistName,
    });
    // Inner envelope: storyArtist returns {success:false, error:"not found"}
    // wrapped in the outer {success:true, data:...}. Check both.
    if (!data || data.success === false || !data.value) return null;
    return typeof data.value === "string" ? data.value : null;
  }

  /**
   * Fetch similar artists via getSimilarArtists.
   * @param {string} artistName
   * @returns {Promise<Array<{artist:string, albumart:string, uri:string}>>}
   *   Array of similar artist records, or empty array if unavailable.
   */
  async fetchSimilarArtists(artistName) {
    if (!artistName) return [];
    const data = await this._fetchPluginEndpoint("getSimilarArtists", {
      artist: artistName,
    });
    return Array.isArray(data) ? data : [];
  }

  /**
   * Fetch album story text via metavolumio.storyAlbum.
   * @param {string} artistName
   * @param {string} albumName
   * @returns {Promise<string|null>} Story text, or null if unavailable.
   */
  async fetchAlbumStory(artistName, albumName) {
    if (!artistName || !albumName) return null;
    const data = await this._fetchPluginEndpoint("metavolumio", {
      mode: "storyAlbum",
      artist: artistName,
      album: albumName,
    });
    if (!data || data.success === false || !data.value) return null;
    return typeof data.value === "string" ? data.value : null;
  }

  /**
   * Fetch album credits via metavolumio.creditsAlbum.
   * Returns an array of {key, values:[{name, uri}]} where key is the role
   * (e.g. "lead vocals") and values are the credited people/places.
   * URIs are MusicBrainz IDs (mbid:/artist/...), NOT Volumio URIs — they
   * are display-only here; cross-navigation uses the name with the
   * globalUriArtist/Name fallback path.
   * @param {string} artistName
   * @param {string} albumName
   * @returns {Promise<Array<{key:string, values:Array<{name:string, uri:string}>}>>}
   */
  async fetchAlbumCredits(artistName, albumName) {
    if (!artistName || !albumName) return [];
    const data = await this._fetchPluginEndpoint("metavolumio", {
      mode: "creditsAlbum",
      artist: artistName,
      album: albumName,
    });
    if (!data || data.success === false || !Array.isArray(data.value)) return [];
    return data.value;
  }

  // ── Cloud pairing (standalone-only stubs) ─────────────────

  /**
   * Contract parity with VolumioAdapter.fetchCloudStatus. Cloud pairing
   * is standalone-only: the /api/cloud route lives on the plugin's
   * Express server, which the HA-hosted panel never talks to. Always
   * resolves to null — callers read null as "no cloud surface in this
   * mode". HA's read-only view of every player is fetchPlayersCloud().
   * @returns {Promise<null>}
   */
  async fetchCloudStatus() {
    return null;
  }

  /**
   * Each player's LitGUI cloud status, fetched by the integration from the
   * player's GET /api/cloud (volumio_ws/cloud_status; the browser never
   * calls the player). Resolves to [{ config_entry_id, status }] with
   * status null for a player the integration couldn't reach, or null when
   * the command itself failed (e.g. an integration without it). Never throws.
   * @returns {Promise<Array<{config_entry_id: string, status: object|null}>|null>}
   */
  async fetchPlayersCloud() {
    if (!this._hass) return null;
    try {
      const result = await this._hass.connection.sendMessagePromise({
        type: "volumio_ws/cloud_status",
      });
      return Array.isArray(result?.players) ? result.players : null;
    } catch {
      return null;
    }
  }

  /**
   * Contract parity with VolumioAdapter.submitPairCode — standalone-only
   * like fetchCloudStatus. Always resolves to null.
   * @param {string} code Pairing code (ignored in HA mode).
   * @returns {Promise<null>}
   */
  async submitPairCode(code) {
    return null;
  }

  // ── Internals ─────────────────────────────────────────────

  _normalize() {
    const entity = this._entityId
      ? this._hass?.states?.[this._entityId]
      : null;
    return normalizeState(entity, this._sensorBase, this._hass);
  }

  _isDeviceAvailable(device) {
    const entity = device.entity_id
      ? this._hass?.states?.[device.entity_id]
      : null;
    return !!entity && entity.state !== "unavailable";
  }

  _availabilityKey() {
    let key = "";
    for (const d of this._devices) key += this._isDeviceAvailable(d) ? "1" : "0";
    return key;
  }

  /**
   * The device to show, given the preferred one (active, or saved on
   * first load). See "Device choice" in the header.
   */
  _chooseDevice(preferred) {
    if (
      preferred &&
      (preferred.config_entry_id === this._explicitDeviceId ||
        this._isDeviceAvailable(preferred))
    ) {
      return preferred;
    }
    return (
      this._devices.find((d) => this._isDeviceAvailable(d)) ||
      preferred ||
      this._devices[0] ||
      null
    );
  }

  /** Make `device` active without touching localStorage. */
  async _switchDevice(device) {
    this._unsubscribeQueue();
    this._applyDevice(device);
    this._fireDevices();
    // Always notify, even if attributes happen to match: listeners need
    // to know we switched devices.
    const next = this._normalize();
    this._lastState = next;
    this._fireState(next);
    await this._subscribeQueue();
  }

  _applyDevice(device) {
    this._deviceGen++;
    if (!device) {
      this._activeDevice = null;
      this._configEntryId = null;
      this._entityId = null;
      this._sensorBase = null;
      return;
    }
    this._activeDevice = device;
    this._configEntryId = device.config_entry_id;
    this._entityId = device.entity_id || null;
    this._sensorBase = device.entity_id
      ? device.entity_id.replace("media_player.", "")
      : null;
  }

  async _initDevices() {
    if (!this._hass) return;

    let devices = [];
    try {
      const result = await this._hass.connection.sendMessagePromise({
        type: "volumio_ws/list_devices",
      });
      devices = Array.isArray(result?.devices) ? result.devices : [];
    } catch (err) {
      console.error("[ha-adapter] list_devices failed:", err);
      this._devices = [];
      await this._switchDevice(null);
      return;
    }

    this._devices = devices;

    const savedId = readSelectedDevice();
    const saved = devices.find((d) => d.config_entry_id === savedId);
    // If saved selection is gone, clear it so future loads pick fresh.
    if (savedId && !saved) {
      writeSelectedDevice(null);
    }

    // Preferred: the active device while it is still listed, else the saved one.
    const current = devices.find(
      (d) => d.config_entry_id === this._configEntryId
    );
    const active = this._chooseDevice(current || saved);

    // A different device (or the first one): same path as a live switch,
    // so listeners hear about it before the new queue arrives.
    if ((active?.config_entry_id ?? null) !== this._configEntryId) {
      await this._switchDevice(active);
      return;
    }

    // Same device: pick up its refreshed record, then notify.
    this._applyDevice(active);
    const next = this._normalize();
    this._lastState = next;
    this._fireState(next);
    this._fireDevices();
  }

  async _subscribeQueue() {
    if (this._queueUnsub || !this._hass || !this._configEntryId) return;
    const gen = ++this._queueGen;
    const live = () => gen === this._queueGen;
    const cei = this._configEntryId;
    try {
      const unsub = await this._hass.connection.subscribeMessage(
        (msg) => {
          if (live() && msg.queue) {
            this._notifyQueue([...msg.queue]);
          }
        },
        { type: "volumio_ws/subscribe_queue", config_entry_id: cei }
      );
      // Superseded while subscribing (device switch, disconnect): drop it.
      if (!live()) {
        if (typeof unsub === "function") unsub();
        return;
      }
      this._queueUnsub = unsub;
    } catch (err) {
      console.warn("[ha-adapter] Queue subscription failed:", err);
    }
    if (!live()) return;

    // Belt-and-suspenders: also fetch queue via service call so the
    // panel has data immediately even if the push hasn't fired yet.
    try {
      const result = await this.call("queue_get", {}, cei);
      if (live() && result?.response?.queue) {
        this._notifyQueue([...result.response.queue]);
      }
    } catch {
      // Silent
    }
  }

  _unsubscribeQueue() {
    this._queueGen++;
    if (this._queueUnsub) {
      if (typeof this._queueUnsub === "function") {
        this._queueUnsub();
      }
      this._queueUnsub = null;
    }
  }

  _notifyQueue(queue) {
    for (const cb of this._queueListeners) {
      try {
        cb(queue);
      } catch (err) {
        console.error("[ha-adapter] Queue listener error:", err);
      }
    }
  }

  _fireState(next) {
    for (const cb of this._stateListeners) {
      try {
        cb(next);
      } catch (err) {
        console.error("[ha-adapter] State listener error:", err);
      }
    }
  }

  _fireDevices() {
    this._availabilitySent = this._availabilityKey();
    const payload = {
      devices: this._devices.map((d) => ({ ...d, available: this._isDeviceAvailable(d) })),
      activeId: this._configEntryId,
    };
    for (const cb of this._devicesListeners) {
      try {
        cb(payload);
      } catch (err) {
        console.error("[ha-adapter] Devices listener error:", err);
      }
    }
  }

  async _mediaPlayerCall(service, data = {}) {
    if (!this._hass || !this._entityId) {
      throw new Error(`Adapter not ready: media_player.${service}`);
    }
    return await this._hass.callService("media_player", service, {
      entity_id: this._entityId,
      ...data,
    });
  }
}
