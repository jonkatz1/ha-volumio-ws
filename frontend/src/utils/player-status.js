/** Phone app: what the player list and the panel's player menu say about a player. */
import { formatClock } from "./format-utils.js";

const offline = (p, vpn) => (p.lastSeen ? `Offline since ${formatClock(p.lastSeen)}` : "Offline") + (vpn && p.address ? ". A VPN is on and may block it." : "");

/** The line under a player's name. `vpn`: the phone has one on, which may keep it from the home network. */
export function playerStatus(p, vpn = false) {
  if (p.plugin === "none") return "Install LitGUI on this player";
  if (p.plugin === "outdated") return "Update LitGUI on this player";
  if (!p.online) return offline(p, vpn);
  return p.plugin === "current" ? "Ready" : "Checking…";
}

/** Can it be opened and used now? playerStatus says why not. */
export const canOpen = (p) => p.plugin === "current" && p.online;
