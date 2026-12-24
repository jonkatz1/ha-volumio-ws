/**
 * Phone app entry — P9-A (P9-DESIGN.md §1.3).
 *
 * <litgui-app> is the shell the LitGUI phone app (repo litgui-app) puts in its bundled page: the
 * player list, or the panel in `app` mode for one player. The app sets `litnet` (its native layer;
 * the contract is in adapters/app-adapter.js), plus here:
 *   startDiscovery() / stopDiscovery()   the player list is on screen: look for players, check them
 *   addManual(address)                   the one address the page may pass on; rejects with a `code`
 *   removePlayer(id)                     forgets a player found or added at home; its link stays
 * for remote access (components/app-remote.js; P9-DESIGN §2.2), where the codes and tokens never pass here:
 *   link()                               opens LitGUI's site in the browser; onLink tells, also when it can't
 *   typeCode()                           asks for the browser's code in a dialog of the phone's own
 *   retryLink() / cancelLink()
 *   onLink(cb) -> unsubscribe            cb({ phase, error, retry, startOver, players, oldPhone }) now and on every change
 *   startOver() -> { done }              forgets every link, when onLink offers it (startOver)
 *   oldPhoneSeen()                       the user has read what onLink says with `oldPhone`
 *   unlink(was) -> { unlinked, linkedAgain }  false: the phone forgot the player, but LitGUI couldn't be told; rejects
 *                                        when the phone couldn't store it, and still has the link
 * and `version`, and calls handleBack() for the phone's back button.
 *
 * Build: npm run build:app   (rollup.app.js — output goes to the sibling litgui-app checkout's www/,
 * which commits the bundle).
 */

import { LitElement, html, css } from "lit";
import { keyed } from "lit/directives/keyed.js";
import { appHistoryKey } from "./volumio-panel.js";
import { listRefsKey } from "./adapters/volumio-adapter.js";
import { isOnlyLink } from "./components/app-players.js";
import { AppCache } from "./utils/app-cache.js";
import { showPresses } from "./utils/press-feedback.js";
import { NOT_STORED, unlinkNote } from "./utils/remote-access.js";
import { safeGet, safeSet, safeRemove } from "./utils/storage-utils.js";

const LAST_PLAYER_KEY = "litgui-app-player";

/**
 * The row of what the user opened. `anchor` is a link (a row's `was`) or, without one, a player at home (its id).
 * Two players can give the same id, so an id alone never leads from the one to the other.
 */
const rowOf = (players, anchor) => players.find((p) => anchor && (p.was === anchor || (p.id === anchor && p.address)));

export class LitguiApp extends LitElement {
  static get properties() {
    return {
      litnet: { attribute: false },
      version: { type: String },
      _players: { state: true },
      _vpn: { state: true },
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
    showPresses(this);
    this.litnet = null;
    this.version = "";
    this.cache = new AppCache();
    this._players = [];
    this._vpn = false;
    this._player = null; // { litnet, playerId, cache, anchor } of the open player; null = the player list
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
    this.litnet.onPlayers((players, vpn) => {
      this._players = players;
      this._vpn = vpn;
      if (first) {
        first = false;
        const last = safeGet(LAST_PLAYER_KEY);
        const player = rowOf(players, last);
        if (player?.plugin === "current") this._open(player.id, last);
        else this._showPlayers();
      } else if (this._player) this._follow();
    });
  }

  /** What the user opened stays open, wherever it is in the new list; no other row takes its place. */
  _follow() {
    const { playerId, anchor } = this._player;
    const row = rowOf(this._players, anchor);
    if (!row) {
      const note = this._note;
      this._showPlayers();
      this._note = note;
    } else if (row.id !== playerId) this._open(row.id, anchor);
  }

  render() {
    if (this._player) {
      return keyed(`${this._player.anchor} ${this._player.playerId}`, html`
        <volumio-panel
          app
          .appPlayer=${this._player}
          @litgui-app-player=${this._onOpen}
          @litgui-app-players=${this._showPlayers}
          @litgui-app-link=${this._onLink}
          @litgui-app-unlink=${this._onUnlink}
        ></volumio-panel>
      `);
    }
    return html`
      <litgui-app-players
        .players=${this._players}
        .vpn=${this._vpn}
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

  _open(playerId, anchor = this._players.find((p) => p.id === playerId)?.was || playerId) {
    safeSet(LAST_PLAYER_KEY, anchor);
    this.litnet.stopDiscovery();
    this._note = "";
    this._player = { litnet: this.litnet, playerId, cache: this.cache, anchor };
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

  /** Unlinked in the panel, which closes when that was the only way to the player: what it can't say then is said here. */
  async _onUnlink(e) {
    this._note = unlinkNote(await e.detail.result.catch(() => null)); // failed: the panel stays, and says so
  }

  async _onRemove(e) {
    const { id } = e.detail;
    const player = this._players.find((p) => p.id === id);
    if (!player) return;
    const { was } = player;
    try {
      const done = await (isOnlyLink(player) ? this.litnet.unlink(was) : this.litnet.removePlayer(id));
      this._note = unlinkNote(done);
      if (done?.linkedAgain) return; // it is still there, and so is what is known of it
    } catch {
      this._note = NOT_STORED;
      return;
    }
    if ([id, was].includes(safeGet(LAST_PLAYER_KEY))) safeRemove(LAST_PLAYER_KEY);
    safeRemove(appHistoryKey(id));
    safeRemove(listRefsKey(id));
    await this.cache.clearPlayer(id);
  }
}

customElements.define("litgui-app", LitguiApp);
