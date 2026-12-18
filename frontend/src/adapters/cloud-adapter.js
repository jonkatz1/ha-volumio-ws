/**
 * Cloud Adapter — VolumioAdapter for the LitGUI player shell that the tunnel-auth Worker serves
 * on the device host itself (T70, X-2 Option C: https://{uuid}.litgui.app / .litgui.dev).
 * Same EIO3 protocol and public contract as volumio-adapter.js; only the origin differs.
 *
 * Everything is SAME-ORIGIN with the page: the WebSocket (/socket.io/), album art (/albumart) and
 * REST (/api/v1/pluginEndpoint) go to location.origin, so the browser sends the host-only
 * __Host-lgd cookie and the Worker checks Origin (pin 3). The Worker forwards exactly those three
 * routes through the Cloudflare tunnel to the device's :3000; https/wss on 443, never a port.
 *
 * Usage:
 *   const adapter = new CloudAdapter();
 *   await adapter.connect({ host });   // host must be location.host (the panel enforces it)
 *   // ...then the entire VolumioAdapter surface, unchanged
 */

import { VolumioAdapter } from "./volumio-adapter.js";

export class CloudAdapter extends VolumioAdapter {
  constructor() {
    super();
    this._resumeListening = false;
  }

  /** Connects to the page's own origin; also reconnects at once when the page resumes. */
  async connect(opts = {}) {
    this._listenForResume(true);
    return super.connect(opts);
  }

  async disconnect() {
    this._listenForResume(false);
    return super.disconnect();
  }

  /**
   * HTTP origin for REST and album art: the page's own origin (same-origin, cookie sent by
   * default; credentials stay "same-origin").
   * @returns {string}
   */
  _httpBase() {
    return window.location.origin;
  }

  /**
   * Socket.io EIO3 WebSocket URL on the page's own host — wss on 443, no port suffix.
   * @returns {string}
   */
  _wsUrl() {
    return `wss://${window.location.host}/socket.io/?EIO=3&transport=websocket`;
  }

  /**
   * T70 (stale state after idle): hidden tabs throttle the ping and reconnect timers, and a
   * suspended page (bfcache, sleep) resumes with a dead socket. On visibility, network or
   * page-show resume, reconnect immediately instead of waiting out the backoff.
   */
  _onResume = () => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    this.reconnectNow();
  };

  _listenForResume(on) {
    if (typeof window === "undefined" || on === this._resumeListening) return;
    this._resumeListening = on;
    const method = on ? "addEventListener" : "removeEventListener";
    document[method]("visibilitychange", this._onResume);
    window[method]("online", this._onResume);
    window[method]("pageshow", this._onResume);
  }

  /**
   * Cloud pairing surface is LAN-only (the plugin's :7777 is not tunnel-mapped, by design — T56
   * ratification 3). Null stub, same contract as ha-adapter.js: callers read null as "no cloud
   * surface in this mode".
   * @returns {Promise<null>}
   */
  async fetchCloudStatus() {
    return null;
  }

  /**
   * LAN-only like fetchCloudStatus — always resolves to null.
   * @param {string} code Pairing code (ignored in cloud mode).
   * @param {string} [origin] Ignored in cloud mode.
   * @returns {Promise<null>}
   */
  async submitPairCode(code, origin) {
    return null;
  }
}
