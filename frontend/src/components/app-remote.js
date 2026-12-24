/**
 * litgui-app-remote: "Remote access for this phone" in the phone app (P9-DESIGN §1.3, §2.2): link the phone to
 * an account, how far that is, and the linked players with what is wrong with a link, Re-link and Unlink.
 * On the player list, and in a player's settings for that player.
 *
 * Properties:
 *   litnet: the app's native layer (adapters/app-adapter.js, app-panel.js)
 *   player: string - only this player, or "" for all of them
 */
import { LitElement, html, css } from "lit";
import { NOT_STORED, OLD_PHONE, STARTED_OVER, linkView, needsRelink, remoteProblem, remoteStatus, unlinkNote } from "../utils/remote-access.js";

const BUTTONS = { link: "Link this phone", code: "Enter code", retry: "Try again", cancel: "Cancel", over: "Forget links…", forget: "Forget links", keep: "Keep them" };

export class LitguiAppRemote extends LitElement {
  static get properties() {
    return {
      litnet: { attribute: false },
      player: { type: String },
      _players: { state: true },
      _progress: { state: true },
      _confirm: { state: true },
      _note: { state: true },
      _over: { state: true },
    };
  }

  static get styles() {
    return css`
      :host {
        display: block;
        color: var(--primary-text-color);
      }
      h2 {
        margin: 0 0 8px;
        font-size: 16px;
        font-weight: 600;
      }
      p {
        margin: 0;
        font-size: 13px;
        line-height: 1.5;
        color: var(--secondary-text-color);
      }
      .error {
        color: var(--error-color, #cf6679);
      }
      .row {
        display: flex;
        align-items: center;
        gap: 12px;
        padding: 10px 0;
      }
      .text {
        flex: 1;
        min-width: 0;
      }
      .name {
        font-size: 14px;
        font-weight: 500;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .buttons {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
        margin-top: 12px;
      }
      button {
        min-height: 40px;
        padding: 0 16px;
        font: inherit;
        font-size: 14px;
        font-weight: 600;
        border: none;
        border-radius: 10px;
        cursor: pointer;
        color: #0c0b09;
        background: var(--primary-color, #ef9f27);
      }
      button.plain {
        color: var(--secondary-text-color);
        background: transparent;
        border: 1px solid var(--divider-color, rgba(255, 255, 255, 0.12));
      }
      button.confirm {
        color: var(--error-color, #cf6679);
      }
    `;
  }

  constructor() {
    super();
    this.litnet = null;
    this.player = "";
    this._players = [];
    this._progress = { phase: "idle" };
    this._confirm = "";
    this._note = "";
    this._over = false;
    this._off = [];
  }

  connectedCallback() {
    super.connectedCallback();
    this._listen();
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    for (const off of this._off) off();
    this._off = [];
  }

  willUpdate(changed) {
    if (changed.has("litnet")) this._listen();
  }

  _listen() {
    if (!this.litnet || this._off.length) return;
    this._off = [
      this.litnet.onPlayers((players) => { this._players = players; }),
      this.litnet.onLink((progress) => {
        this._progress = progress;
        this._over = false;
      }),
    ];
  }

  render() {
    const linked = this._players.filter((p) => p.remote);
    const shown = this.player ? linked.filter((p) => p.id === this.player) : linked;
    const { text, error, buttons } = linkView(this._progress, linked.length > 0, this._over);
    return html`
      <h2>Remote access for this phone</h2>
      ${shown.map((p) => this._renderPlayer(p))}
      ${this._note ? html`<p class="error" role="alert">${this._note}</p>` : ""}
      <p class=${error ? "error" : ""} role="status">${text}</p>
      ${this._progress.oldPhone ? html`
        <p class="error" role="alert">${OLD_PHONE}</p>
        <div class="buttons"><button class="plain" @click=${() => this._onOldPhoneSeen()}>Got it</button></div>
      ` : ""}
      <div class="buttons">
        ${buttons.map((b, i) => html`<button class=${i ? "plain" : ""} @click=${() => this._onButton(b)}>${b === "link" && (error || linked.length) ? (error ? "Start again" : "Link players") : BUTTONS[b]}</button>`)}
      </div>
    `;
  }

  _renderPlayer(p) {
    const confirm = this._confirm === p.was;
    return html`
      <div class="row">
        <div class="text">
          <div class="name">${p.name}</div>
          <p class=${remoteProblem(p) ? "error" : ""}>${remoteStatus(p)}</p>
        </div>
        ${needsRelink(p) || p.remote.ends ? html`<button @click=${() => this._onButton("link")}>Re-link</button>` : ""}
        <button
          class="plain ${confirm ? "confirm" : ""}"
          aria-label="Unlink ${p.name}"
          @click=${() => this._onUnlink(p.was)}
          @blur=${() => { this._confirm = ""; }}
        >${confirm ? "Unlink?" : "Unlink"}</button>
      </div>
    `;
  }

  async _onButton(button) {
    this._note = "";
    this._over = button === "over";
    const { litnet } = this;
    if (button === "code") litnet.typeCode();
    else if (button === "retry") litnet.retryLink();
    else if (button === "cancel") litnet.cancelLink();
    else if (button === "forget") this._note = (await litnet.startOver()).done ? STARTED_OVER : "";
    else if (button === "link") litnet.link();
  }

  async _onOldPhoneSeen() {
    try {
      await this.litnet.oldPhoneSeen();
    } catch {
      this._note = NOT_STORED;
    }
  }

  /** `id`: the link's own name. The id the player gives itself could be another's by now. */
  async _onUnlink(id) {
    if (this._confirm !== id) {
      this._confirm = id;
      return;
    }
    this._confirm = "";
    try {
      const result = this.litnet.unlink(id);
      this.dispatchEvent(new CustomEvent("litgui-app-unlink", { detail: { result }, bubbles: true, composed: true }));
      this._note = unlinkNote(await result);
    } catch {
      this._note = NOT_STORED;
    }
  }
}

customElements.define("litgui-app-remote", LitguiAppRemote);
