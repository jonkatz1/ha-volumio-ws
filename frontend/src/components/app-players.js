/**
 * litgui-app-players — the phone app's player list (P9-DESIGN §3): every player found on this
 * network, remembered or added by address, with what the app can do with it.
 *
 * Properties:
 *   players: array - LitNet's players [{ id, name, address, home, online, plugin, manual, lastSeen, remote? }];
 *   vpn: boolean - the phone has a VPN on;
 *     plugin is "current", "outdated", "none" or "unknown" (P9-DESIGN §3.2 step 2); home: it answers on this
 *     network; online: here or through the cloud; remote: its link to this phone (utils/remote-access.js)
 *   litnet: the native layer, for the remote access part
 *   last: Map id -> cached last state (Volumio pushState)
 *   adding: boolean - an address is being checked
 *   addError: string - LitNet's code for the last address refused, or ""
 *   note: string - something to say about the last player removed, or ""
 *   version: string - app version
 *
 * Events: litgui-app-player { id }, litgui-app-add { address }, litgui-app-remove { id }
 */
import { LitElement, html, css } from "lit";
import { formatClock } from "../utils/format-utils.js";
import { remoteProblem } from "../utils/remote-access.js";
import { iconLight } from "../assets/branding/index.js";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import "./litgui-icon.js";
import "./app-remote.js";

const ADD_ERRORS = {
  invalid_address: "Enter the player's IP address or name, for example 192.168.1.20.",
  not_found: "No device with that name was found.",
  not_home_network: "That address isn't on your home network.",
  unreachable: "Nothing answered at that address.",
  vpn: "Nothing answered at that address. A VPN is on and may block it: allow the local network in the VPN app, or turn the VPN off, then try again.",
  too_many: "The list is full. Remove a player first.",
  no_player: "Something answered at that address, but not as a player that is ready. If your player is starting, wait a minute, then try again.",
  not_volumio: "The device at that address isn't a Volumio player.",
};

/** Not found or added at home: this phone knows it by its link alone. */
export const isOnlyLink = (p) => !!p.remote && !p.address;

const offline = (p, vpn) => (p.lastSeen ? `Offline since ${formatClock(p.lastSeen)}` : "Offline") + (vpn && p.address ? ". A VPN is on and may block it." : "");

/** The line under a player's name. `vpn`: the phone has one on, which may keep it from the home network. */
export function playerStatus(p, vpn = false) {
  if (p.plugin === "none") return "Install LitGUI on this player";
  if (p.plugin === "outdated") return "Update LitGUI on this player";
  if (!p.online) return remoteProblem(p) || offline(p, vpn);
  if (p.plugin !== "current") return "Checking…";
  return p.home === false ? "Ready, away from home" : "Ready";
}

class LitguiAppPlayers extends LitElement {
  static get properties() {
    return {
      players: { attribute: false },
      vpn: { attribute: false },
      litnet: { attribute: false },
      last: { attribute: false },
      adding: { type: Boolean },
      addError: { type: String },
      note: { type: String },
      version: { type: String },
      _confirm: { state: true },
    };
  }

  static get styles() {
    return css`
      :host {
        display: block;
        height: 100%;
        overflow-y: auto;
        box-sizing: border-box;
        padding: 24px 16px;
        color: var(--primary-text-color);
      }
      header {
        display: flex;
        align-items: center;
        gap: 12px;
        margin-bottom: 24px;
      }
      header .mark {
        width: 36px;
        height: 36px;
      }
      header .mark svg {
        width: 100%;
        height: 100%;
      }
      h1 {
        font-size: 20px;
        font-weight: 600;
        margin: 0;
      }
      ul {
        list-style: none;
        margin: 0;
        padding: 0;
      }
      li {
        display: flex;
        align-items: stretch;
        margin-bottom: 8px;
        border-radius: 12px;
        background: var(--card-background-color, #1a1a1a);
        overflow: hidden;
      }
      button {
        font: inherit;
        color: inherit;
        border: none;
        background: transparent;
        cursor: pointer;
      }
      .open {
        flex: 1;
        min-width: 0;
        display: flex;
        align-items: center;
        gap: 12px;
        min-height: 64px;
        padding: 10px 16px;
        text-align: left;
      }
      .open:disabled {
        cursor: default;
      }
      .dot {
        flex: none;
        width: 10px;
        height: 10px;
        border-radius: 50%;
        background: #616161;
      }
      .dot.online {
        background: #4caf50;
      }
      .text {
        min-width: 0;
      }
      .name {
        font-size: 16px;
        font-weight: 500;
      }
      .text div {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .sub {
        margin-top: 2px;
        font-size: 13px;
        color: var(--secondary-text-color);
      }
      .open:disabled .name {
        color: var(--secondary-text-color);
      }
      .open:disabled .sub {
        white-space: normal;
      }
      .remove {
        flex: none;
        min-width: 48px;
        padding: 0 12px;
        color: var(--secondary-text-color);
      }
      .remove.confirm {
        color: var(--error-color, #cf6679);
      }
      .empty {
        padding: 24px 0;
        text-align: center;
        color: var(--secondary-text-color);
      }
      form {
        margin-top: 24px;
      }
      label {
        display: block;
        margin-bottom: 8px;
        font-size: 14px;
        color: var(--secondary-text-color);
      }
      .row {
        display: flex;
        gap: 8px;
      }
      input {
        flex: 1;
        min-width: 0;
        height: 48px;
        box-sizing: border-box;
        padding: 0 14px;
        font: inherit;
        color: inherit;
        border: 1px solid var(--divider-color, rgba(255, 255, 255, 0.12));
        border-radius: 10px;
        background: var(--card-background-color, #1a1a1a);
      }
      .add {
        height: 48px;
        padding: 0 20px;
        border-radius: 10px;
        font-weight: 600;
        color: #0c0b09;
        background: var(--primary-color, #ef9f27);
      }
      .add:disabled {
        opacity: 0.5;
      }
      .error {
        margin-top: 8px;
        font-size: 13px;
        color: var(--error-color, #cf6679);
      }
      litgui-app-remote {
        margin-top: 32px;
      }
      footer {
        margin-top: 32px;
        text-align: center;
        font-size: 12px;
        color: var(--secondary-text-color);
      }
    `;
  }

  constructor() {
    super();
    this.players = [];
    this.vpn = false;
    this.litnet = null;
    this.last = new Map();
    this.adding = false;
    this.addError = "";
    this.note = "";
    this.version = "";
    this._confirm = "";
  }

  render() {
    return html`
      <header>
        <span class="mark">${unsafeHTML(iconLight)}</span>
        <h1>Players</h1>
      </header>
      ${this.players.length
        ? html`<ul>${this.players.map((p) => this._renderPlayer(p))}</ul>`
        : html`<div class="empty" role="status">Looking for players on this network…${this.vpn ? html`<br />A VPN is on and may block them: allow the local network in the VPN app, or turn the VPN off.` : ""}</div>`}
      ${this.note ? html`<div class="error" role="alert">${this.note}</div>` : ""}
      <form @submit=${this._onAdd}>
        <label for="address">Add a player by address</label>
        <div class="row">
          <input id="address" type="text" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="192.168.1.20" />
          <button class="add" ?disabled=${this.adding}>${this.adding ? "Checking…" : "Add"}</button>
        </div>
        ${this.addError ? html`<div class="error" role="alert">${ADD_ERRORS[this.addError] || "The player couldn't be added."}</div>` : ""}
      </form>
      <litgui-app-remote .litnet=${this.litnet}></litgui-app-remote>
      ${this.version ? html`<footer>LitGUI app ${this.version}</footer>` : ""}
    `;
  }

  _renderPlayer(p) {
    const last = this.last.get(p.id);
    const track = last?.title ? [last.title, last.artist].filter(Boolean).join(" · ") : "";
    const confirm = this._confirm === p.id;
    const word = isOnlyLink(p) ? "Unlink" : "Remove";
    return html`
      <li>
        <button class="open" ?disabled=${p.plugin !== "current"} @click=${() => this._emit("litgui-app-player", { id: p.id })}>
          <span class="dot ${p.online ? "online" : ""}"></span>
          <span class="text">
            <div class="name">${p.name}</div>
            <div class="sub">${playerStatus(p, this.vpn)}</div>
            ${track ? html`<div class="sub">${p.online ? "Last seen playing" : "Last played"}: ${track}</div>` : ""}
            ${p.address ? html`<div class="sub">${p.address}</div>` : ""}
          </span>
        </button>
        ${p.home && !p.manual ? "" : html`
          <button
            class="remove ${confirm ? "confirm" : ""}"
            aria-label="${word} ${p.name}"
            @click=${() => this._onRemove(p.id)}
            @blur=${() => { this._confirm = ""; }}
          >${confirm ? word : html`<litgui-icon icon="mdi:close"></litgui-icon>`}</button>
        `}
      </li>
    `;
  }

  updated(changed) {
    if (changed.get("adding") && !this.adding && !this.addError) {
      const input = this.shadowRoot.querySelector("#address");
      input.value = "";
      input.blur();
    }
  }

  _onRemove(id) {
    if (this._confirm !== id) {
      this._confirm = id;
      return;
    }
    this._confirm = "";
    this._emit("litgui-app-remove", { id });
  }

  _onAdd(e) {
    e.preventDefault();
    const address = this.shadowRoot.querySelector("#address").value.trim();
    if (address) this._emit("litgui-app-add", { address });
  }

  _emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail, bubbles: true, composed: true }));
  }
}

customElements.define("litgui-app-players", LitguiAppPlayers);
