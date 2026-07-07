/**
 * Cloud Adapter — VolumioAdapter over the Cloudflare tunnel, for remote
 * access at https://{deviceId}.litgui.com. Same EIO3 protocol and public
 * contract as volumio-adapter.js; only the origin construction differs.
 *
 * The tunnel ingress maps the public hostname to the device's :3000
 * origin, so everything rides standard TLS ports: https/wss on 443,
 * never a port suffix. cloudflared proxies the WebSocket transparently —
 * the EIO3 wire protocol is unchanged.
 *
 * Usage:
 *   const adapter = new CloudAdapter();
 *   await adapter.connect({ host });   // host = tunnel hostname, e.g. "{deviceId}.litgui.com"
 *   // ...then the entire VolumioAdapter surface, unchanged
 */

import { VolumioAdapter } from "./volumio-adapter.js";

/**
 * Connects through the Cloudflare tunnel at {deviceId}.litgui.com.
 * connect({ host }) takes the tunnel hostname — no port; the tunnel
 * serves 443 only. Inherits the entire VolumioAdapter surface:
 * lifecycle, call() mapping, push listeners, REST helpers, reconnect.
 */
export class CloudAdapter extends VolumioAdapter {
  /**
   * HTTP origin for REST, albumart, cloud-config. Tunnel origin is
   * https on 443 — no port suffix.
   * @returns {string}
   */
  _httpBase() {
    return `https://${this._host}`;
  }

  /**
   * Socket.io EIO3 WebSocket URL — wss on 443, no port suffix.
   * @returns {string}
   */
  _wsUrl() {
    return `wss://${this._host}/socket.io/?EIO=3&transport=websocket`;
  }

  /**
   * Cloud pairing surface is LAN-only (:7777 is not tunnel-mapped, by
   * design — T56 ratification 3). Null stub, same contract as
   * ha-adapter.js: callers read null as "no cloud surface in this mode".
   * @returns {Promise<null>}
   */
  async fetchCloudStatus() {
    return null;
  }

  /**
   * LAN-only like fetchCloudStatus — always resolves to null.
   * @param {string} code Pairing code (ignored in cloud mode).
   * @returns {Promise<null>}
   */
  async submitPairCode(code) {
    return null;
  }
}
