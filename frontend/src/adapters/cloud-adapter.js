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
 * Page resume (visibility, pageshow, online, focus: probe or reconnect at once, stale marking) is
 * the base adapter's (T70-W), shared with LAN mode.
 *
 * T70-T: player taps are one same-origin POST /__litgui/cmd {cmd, value?} each; the Worker checks
 * cookie + Origin and builds the device's REST command itself (the queue is the base adapter's).
 *
 * Usage:
 *   const adapter = new CloudAdapter();
 *   await adapter.connect({ host });   // host must be location.host (the panel enforces it)
 *   // ...then the entire VolumioAdapter surface, unchanged
 */

import { VolumioAdapter } from "./volumio-adapter.js";

export class CloudAdapter extends VolumioAdapter {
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

  /** T70-T: the Worker's tap route (§2.2). Same-origin, so the cookie goes and Origin is exact. */
  _tapRequest(cmd, value) {
    const body = value === undefined ? { cmd } : { cmd, value };
    return [
      `${window.location.origin}/__litgui/cmd`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        credentials: "same-origin",
        redirect: "error", // round 3: never followed (the Worker never redirects a tap)
      },
    ];
  }

  /**
   * T70-T: the Worker's answer (§2.2). Rejected before forwarding (never reached the device):
   * 400/403/404/413/415/503 -> not_delivered, 401 -> auth, 429 -> limited. 502 device_refused ->
   * refused (Volumio did not run it). Any other 502, 504 or other answer -> unknown.
   */
  async _tapOutcome(resp) {
    let body = null;
    try {
      body = await resp.json();
    } catch {
      // not JSON
    }
    switch (resp.status) {
      case 200:
        return body?.ok === true ? "ok" : "unknown";
      case 401:
        return "auth";
      case 429:
        return "limited";
      case 400:
      case 403:
      case 404:
      case 413:
      case 415:
      case 503:
        return "not_delivered";
      case 502:
        return body?.error === "device_refused" ? "refused" : "unknown";
      default:
        return "unknown";
    }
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
