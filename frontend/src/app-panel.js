/**
 * Phone app entry — P9-A (P9-DESIGN.md §1.3).
 *
 * <litgui-app> is the shell the LitGUI phone app (repo litgui-app) puts in its bundled page: the
 * player list, or the panel in `app` mode for one player. The app sets `litnet` (its native layer;
 * the contract is in adapters/app-adapter.js), plus here:
 *   startDiscovery() / stopDiscovery()   the player list is on screen: look for players, check them
 *   addManual(address)                   the one address the page may pass on; rejects with a `code`
 *   removePlayer(id) -> { unlinked }     its link to this phone goes too, as with unlink()
 * for remote access (components/app-remote.js; P9-DESIGN §2.2), where the codes and tokens never pass here:
 *   link()                               opens LitGUI's site in the browser; onLink tells, also when it can't
 *   typeCode()                           asks for the browser's code in a dialog of the phone's own
 *   retryLink() / cancelLink()
 *   onLink(cb) -> unsubscribe            cb({ phase, error, retry, startOver, players }) now and on every change
 *   startOver() -> { done }              forgets every link, when onLink offers it (startOver)
 *   unlink(id) -> { unlinked }           false: the phone forgot the player, but LitGUI couldn't be told
 * and `version`, and calls handleBack() for the phone's back button.
 *
 * Build: npm run build:app   (rollup.app.js — output goes to the sibling litgui-app checkout's www/,
 * which commits the bundle).
 */

import { LitElement, html, css } from "lit";
import { keyed } from "lit/directives/keyed.js";
import { appHistoryKey } from "./volumio-panel.js";
import "./components/app-players.js";
import { AppCache } from "./utils/app-cache.js";
import { NOT_TOLD } from "./utils/remote-access.js";
import { safeGet, safeSet, safeRemove } from "./utils/storage-utils.js";

const LAST_PLAYER_KEY = "litgui-app-player";

export class LitguiApp extends LitElement {
  static get properties() {
    return {
      litnet: { attribute: false },
      version: { type: String },
      _players: { state: true },
      _player: { state: true },
      _last: { state: true },
      _adding: { state: true },
      _addError: { state: true },
      _note: { state: true },
    };
  }

  static get styles() {
    return css`
      :host {
        display: block;
        height: 100%;
      }
    `;
  }

  constructor() {
    super();
    this.litnet = null;
    this.version = "";
    this.cache = new AppCache();
    this._players = [];
    this._player = null; // { litnet, playerId, cache } of the open player; null = the player list
    this._last = new Map();
    this._adding = false;
    this._addError = "";
    this._note = "";
  }

  willUpdate(changed) {
    if (changed.has("litnet") && this.litnet) this._start();
  }

  _start() {
    let first = true;
    this.litnet.onPlayers((players) => {
      this._players = players;
      const open = first ? safeGet(LAST_PLAYER_KEY) : this._player?.playerId;
      // A linked player is known by a made-up id until it told its own (`was`): that is the same player.
      const player = players.find((p) => p.id === open) || players.find((p) => open && p.was === open);
      if (first) {
        first = false;
        if (player?.plugin === "current") this._open(player.id);
        else this._showPlayers();
      } else if (player && player.id !== open) this._open(player.id);
    });
  }

  render() {
    if (this._player) {
      return keyed(this._player.playerId, html`
        <volumio-panel
          app
          .appPlayer=${this._player}
          @litgui-app-player=${this._onOpen}
          @litgui-app-players=${this._showPlayers}
          @litgui-app-link=${this._onLink}
        ></volumio-panel>
      `);
    }
    return html`
      <litgui-app-players
        .players=${this._players}
        .litnet=${this.litnet}
        .last=${this._last}
        .adding=${this._adding}
        .addError=${this._addError}
        .note=${this._note}
        .version=${this.version}
        @litgui-app-player=${this._onOpen}
        @litgui-app-add=${this._onAdd}
        @litgui-app-remove=${this._onRemove}
      ></litgui-app-players>
    `;
  }

  /** The phone's back button. false = at the player list: the app goes to the background. */
  handleBack() {
    if (!this._player) return false;
    if (!this.renderRoot.querySelector("volumio-panel").handleBack()) this._showPlayers();
    return true;
  }

  _onOpen(e) {
    this._open(e.detail.id);
  }

  _open(playerId) {
    safeSet(LAST_PLAYER_KEY, playerId);
    this.litnet.stopDiscovery();
    this._player = { litnet: this.litnet, playerId, cache: this.cache };
  }

  async _showPlayers() {
    this._player = null;
    this._addError = "";
    this._note = "";
    this.litnet.startDiscovery();
    const entries = await Promise.all(
      this._players.map(async (p) => [p.id, (await this.cache.last(p.id, "state"))?.value])
    );
    this._last = new Map(entries);
  }

  /** Re-link from the panel: how far that is shows on the player list. */
  _onLink() {
    this._showPlayers();
    this.litnet.link();
  }

  async _onAdd(e) {
    this._adding = true;
    this._addError = "";
    try {
      await this.litnet.addManual(e.detail.address);
    } catch (err) {
      this._addError = err?.code || "failed";
    }
    this._adding = false;
  }

  async _onRemove(e) {
    const { id } = e.detail;
    if (safeGet(LAST_PLAYER_KEY) === id) safeRemove(LAST_PLAYER_KEY);
    safeRemove(appHistoryKey(id));
    const [removed] = await Promise.all([this.litnet.removePlayer(id), this.cache.clearPlayer(id)]);
    this._note = removed?.unlinked === false ? NOT_TOLD : "";
  }
}

customElements.define("litgui-app", LitguiApp);
