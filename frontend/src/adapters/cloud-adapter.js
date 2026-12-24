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
 * T70-T: player taps are one same-origin POST /__litgui/cmd {id, cmd, args?, at?} each; the Worker
 * checks cookie + Origin and forwards it to the LitGUI plugin on the device (round 5; the queue and
 * the same-id retries are the base adapter's).
 *
 * Usage:
 *   const adapter = new CloudAdapter();
 *   await adapter.connect({ host });   // host must be location.host (the panel enforces it)
 *   // ...then the entire VolumioAdapter surface, unchanged
 */

import { VolumioAdapter } from "./volumio-adapter.js";

/**
 * T70-T: the Worker's non-answer statuses. Refused before forwarding: 400/403/404/413/415 ->
 * not_delivered, 401 -> auth, 429 -> limited. 502 device_refused -> refused (the plugin refused
 * it); 502 plugin_outdated -> plugin_outdated (no plugin answers the tap endpoint, round 6).
 * 503 (D1), other 502s and 504 may be passing: retried with the same id. (Also the phone app's, P9-C.)
 */
export function cloudTapOutcome(status, answer) {
  switch (status) {
    case 401:
      return "auth";
    case 429:
      return "limited";
    case 400:
    case 403:
    case 404:
    case 413:
    case 415:
      return "not_delivered";
    case 502:
      if (answer?.error === "plugin_outdated") return "plugin_outdated";
      return answer?.error === "device_refused" ? "refused" : "retry";
    default:
      return "retry";
  }
}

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

  /**
   * T70-T: the Worker's tap route. Same-origin, so the cookie goes and Origin is exact. Round 5:
   * the body {id, cmd, args?, at?} is forwarded (rebuilt) to the device's pluginEndpoint.
   */
  async _tapRequest(body) {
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

  _tapStatusOutcome(status, answer) {
    return cloudTapOutcome(status, answer);
  }

  /**
   * T73 P1: one AI request to the Worker's POST /__litgui/ai (same origin, cookie + exact Origin;
   * the Worker rebuilds the body, MACs it and forwards it to the plugin's litgui-ai endpoint).
   * Resolves {status, body} (body null when not JSON); rejects only on a network failure.
   * @param {object} body {op, ...fields}
   */
  async aiRequest(body) {
    const res = await fetch(`${window.location.origin}/__litgui/ai`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      credentials: "same-origin",
      redirect: "error",
    });
    let json = null;
    try {
      json = await res.json();
    } catch (e) {
      json = null;
    }
    return { status: res.status, body: json };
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
