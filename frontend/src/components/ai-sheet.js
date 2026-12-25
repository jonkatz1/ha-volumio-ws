/**
 * litgui-ai-sheet — T73 P1 AI playlists sheet (T73-DESIGN.md §12).
 *
 * Cloud shell and phone app: the full sheet over the device-host Worker's POST /__litgui/ai (the adapter's
 * #aiRequest; the app's goes out natively, over the internet also at home), driven by AiSession (utils/ai-flow.js): first use shows the disclosure (Continue /
 * Not now; nothing runs before it is accepted); prompt (≤ 200), "Use current track as a starting
 * point" (off by default), length 10 / 25, Build; progress; the Ready card with Add to queue, Clear
 * and add when the plugin knows it (Play now only when B-2 + B-16 pass) and Discard; footer menu:
 * Clear AI history, Stop using AI on this player, …and clear AI history.
 * An app without a link to the player: `needsLink` { text, button } instead ("litgui-app-link").
 * LAN and HA: `card` { text, href?, label? } (cloud-labels.js aiCard): the way to this sheet in the cloud
 * player. No AI call is made: nothing on the home network can use the account's AI.
 *
 * Text is rendered through Lit bindings (escaped). Fires "litgui-ai-close", "litgui-ai-placed"
 * {added, count, at} when an Add pressed here put tracks in the queue, and "litgui-ai-missed" {message}
 * for how it ended otherwise when the sheet was closed meanwhile.
 */

import { LitElement, html, css } from "lit";
import { live } from "lit/directives/live.js";
import "./litgui-icon.js";
import { renderConsentSummary } from "./ai-consent.js";
import { sourceNames } from "../utils/ai-sources.js";
import {
  AiSession,
  COPY,
  DEFAULT_LENGTH,
  LENGTHS,
  PLAY_NOW_ENABLED,
  limitPromptInput,
  errorCopy,
  consentDetailsUrl,
  siteOrigin,
} from "../utils/ai-flow.js";

class LitguiAiSheet extends LitElement {
  static get properties() {
    return {
      open: { type: Boolean, reflect: true },
      mode: { type: String },
      adapter: { attribute: false },
      track: { attribute: false },
      card: { attribute: false },
      needsLink: { attribute: false },
      _prompt: { state: true },
      _count: { state: true },
      _menu: { state: true },
      _tick: { state: true },
    };
  }

  constructor() {
    super();
    this.open = false;
    this.mode = "volumio";
    this.adapter = null;
    this.track = null;
    this.card = null;
    this.needsLink = null;
    this._prompt = "";
    this._count = DEFAULT_LENGTH;
    this._menu = false;
    this._tick = 0;
    this._session = null;
  }

  updated(changed) {
    // X-14 (P3/P9): the shown item (URI and queue position; the playback record's title/artist can
    // legitimately differ from the queue row's projection, P24). On a change the session drops a seed
    // for the old item and the cached current item, so "Use current track" is off until the next
    // status read; an unchanged item is a no-op. Applied before open() below, so a reopen in the same
    // update reads status for the item now shown
    if (changed.has("track") && this._session) this._session.trackChanged(this.track);
    if (changed.has("open") || changed.has("mode") || (changed.has("needsLink") && !this.needsLink !== !changed.get("needsLink"))) {
      if (this.open && this._full && this.adapter && typeof this.adapter.aiRequest === "function") {
        if (!this._session) {
          this._session = new AiSession({
            request: (body) => this.adapter.aiRequest(body),
            onChange: () => { this._tick++; },
            onPlaced: (added, count, at) => this._tell("litgui-ai-placed", { added, count, at }),
            onMissed: (message) => this._tell("litgui-ai-missed", { message }),
            track: this.track,
            inApp: this.mode === "app",
          });
        }
        this._session.open();
      } else if (this._session) {
        this._session.close();
      }
    }
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    if (this._session) this._session.close();
  }

  /** The sheet itself, not the way to it. */
  get _full() {
    return this.mode === "cloud" || (this.mode === "app" && !this.needsLink);
  }

  _close() {
    this._menu = false;
    this.dispatchEvent(new CustomEvent("litgui-ai-close", { bubbles: true, composed: true }));
  }

  _tell(type, detail) {
    this._menu = false;
    this.dispatchEvent(new CustomEvent(type, { detail, bubbles: true, composed: true }));
  }

  render() {
    if (!this.open) return html``;
    return html`
      <div class="scrim" @click=${this._close}></div>
      <section class="sheet" role="dialog" aria-label="AI playlists">
        <header>
          <span class="title"><litgui-icon icon="mdi:creation"></litgui-icon> AI playlists</span>
          ${this._full && this._session && !["loading", "unavailable", "disclosure"].includes(this._session.view) ? html`
            <button class="icon" title="More" @click=${() => { this._menu = !this._menu; }}>
              <litgui-icon icon="mdi:dots-vertical"></litgui-icon>
            </button>` : ""}
          <button class="icon" title="Close" @click=${this._close}><litgui-icon icon="mdi:close"></litgui-icon></button>
        </header>
        ${this._menu ? this._renderMenu() : ""}
        <div class="body">${this._full ? this._renderCloud() : this.needsLink ? this._renderNeedsLink() : this._renderLocalCard()}</div>
      </section>
    `;
  }

  _renderLocalCard() {
    const { text, href, label } = this.card || {};
    return html`
      <p class="card" role="status">${text || ""}</p>
      ${href ? html`<div class="actions"><a class="primary" href="${href}" target="_blank" rel="noopener noreferrer">${label}</a></div>` : ""}
    `;
  }

  _renderNeedsLink() {
    const { text, button } = this.needsLink;
    return html`
      <p class="card">${text}</p>
      ${this._renderLinkButton(button)}
    `;
  }

  _renderLinkButton(label) {
    return html`<div class="actions"><button class="primary" @click=${() => { this._close(); this._tell("litgui-app-link"); }}>${label}</button></div>`;
  }

  _renderMenu() {
    const s = this._session;
    const act = (fn) => () => { this._menu = false; fn(); };
    return html`
      <div class="menu">
        <button @click=${act(() => s.clearHistory())}>Clear AI history</button>
        <button @click=${act(() => s.withdraw(false))}>Stop using AI on this player</button>
        <button @click=${act(() => s.withdraw(true))}>…and clear AI history</button>
      </div>
    `;
  }

  _renderCloud() {
    const s = this._session;
    if (!s) return html``;
    // one line for every view: a screen reader announces what changes in it
    return html`<p class="msg" role="status">${s.view === "loading" ? "Loading…" : s.message}</p>${s.linkEnded ? this._renderLinkButton("Re-link") : ""}${this._renderView(s)}`;
  }

  _renderView(s) {
    switch (s.view) {
      case "loading":
      case "unavailable":
        return "";
      case "checking":
        return html`<div class="spinner"></div>`;
      case "disclosure":
        return html`
          ${renderConsentSummary(this.mode === "app" ? consentDetailsUrl(this.adapter.aiSite, true) : consentDetailsUrl(siteOrigin()))}
          ${sourceNames(s.status) ? html`<p class="hint">Sources in use: ${sourceNames(s.status)}. You can change them in Settings, under AI playlists.</p>` : ""}
          <div class="actions">
            <button class="primary" ?disabled=${s.busy} @click=${() => s.accept()}>Continue</button>
            <button ?disabled=${s.busy} @click=${this._close}>Not now</button>
          </div>`;
      case "progress":
        return html`
          <div class="spinner"></div>
          <div class="actions"><button @click=${() => s.cancel()}>Cancel</button></div>`;
      case "ready": {
        const r = s.status.job.ready;
        return html`
          <div class="ready">
            <p class="count">${r.count ? `${r.count} tracks ready` : COPY.alreadyQueued}</p>
            <div class="actions">
              <button class="primary" ?disabled=${s.busy} @click=${() => s.place("append")}>Add to queue</button>
              ${s.canReplace ? html`<button aria-describedby="replace-hint" ?disabled=${s.busy} @click=${() => s.place("replace")}>Clear and add</button>` : ""}
              ${PLAY_NOW_ENABLED ? html`<button ?disabled=${s.busy} @click=${() => s.place("playnow")}>Play now</button>` : ""}
              <button ?disabled=${s.busy} @click=${() => s.place("discard")}>Discard</button>
            </div>
            ${s.canReplace ? html`<p class="hint" id="replace-hint">${COPY.replaceHint}</p>` : ""}
          </div>`;
      }
      default:
        return this._renderForm(s);
    }
  }

  _renderForm(s) {
    const t = this.track;
    const hasTrack = !!(t && t.title);
    // P24: the plugin offers no seed projection for the playing item (Webradio, streams)
    const cur = s.status && s.status.radio && s.status.radio.current;
    const noSeed = !!(hasTrack && cur && cur.position === t.position && !cur.seed);
    const offered = s.seedOffered(t);
    return html`
      <textarea
        placeholder="chill jazz for a dinner party"
        .value=${this._prompt}
        @input=${(e) => {
          // P14: ≤ 200 code points, the Worker's count (a native maxlength counts UTF-16 units)
          const v = limitPromptInput(e.target.value);
          if (v !== e.target.value) e.target.value = v;
          this._prompt = v;
        }}
      ></textarea>
      <label class="seed">
        <input type="checkbox" ?disabled=${s.busy || (!s.seed && !s.seedPending && !offered)} .checked=${live(!!(s.seed || s.seedPending))} @change=${(e) => { if (e.target.checked) s.confirmSeed({ ...t }); else s.clearSeed(); }} />
        Use current track as a starting point
      </label>
      ${noSeed ? html`<p class="track">${errorCopy("seed_unavailable")}</p>` : ""}
      ${s.seed ? html`<p class="track">${s.seed.title}${s.seed.artist ? html` · ${s.seed.artist}` : ""}${s.seed.album ? html` · ${s.seed.album}` : ""}</p>` : ""}
      <div class="lengths" role="radiogroup" aria-label="Length">
        ${LENGTHS.map((n) => html`<button role="radio" aria-checked=${n === this._count} class=${n === this._count ? "on" : ""} @click=${() => { this._count = n; }}>${n}</button>`)}
      </div>
      <div class="actions">
        <button class="primary" ?disabled=${s.busy || !!s.seedPending || !this._prompt.trim()} @click=${() => s.build({ prompt: this._prompt, count: this._count, useSeed: !!s.seed })}>Build</button>
      </div>
    `;
  }

  static get styles() {
    return css`
      /* Above the player bar (100), the top bar (110) and the queue/browse flyout scrim and panel
         (190/200), so its body is never painted under the bar; below the toast (9000) and context
         menu (9999), which must stay readable over it. The now-playing lightbox (1000) can't be open
         at the same time: each covers the viewport with a scrim that closes it on click. */
      :host { position: fixed; inset: 0; z-index: 300; pointer-events: none; }
      :host([open]) { pointer-events: auto; }
      .scrim { position: absolute; inset: 0; background: rgba(0, 0, 0, 0.5); }
      .sheet {
        position: absolute; right: 0; bottom: 0; left: 0; margin: 0 auto; max-width: 520px; max-height: 85vh;
        overflow: auto; background: var(--card-background-color, #1c1c1e); color: var(--primary-text-color, #fff);
        border-radius: 16px 16px 0 0; box-shadow: 0 -4px 24px rgba(0, 0, 0, 0.4);
        /* the LAN and cloud shells set viewport-fit=cover: keep the last actions clear of the iOS
           home indicator (0 elsewhere) */
        padding-bottom: env(safe-area-inset-bottom, 0px);
      }
      header { display: flex; align-items: center; gap: 8px; padding: 12px 16px; border-bottom: 1px solid var(--divider-color, rgba(255, 255, 255, 0.08)); }
      .title { flex: 1; font-weight: 600; display: flex; align-items: center; gap: 6px; }
      .body { padding: 16px; display: flex; flex-direction: column; gap: 12px; }
      button { font: inherit; color: inherit; background: var(--secondary-background-color, rgba(255, 255, 255, 0.08)); border: 0; border-radius: 8px; padding: 8px 14px; cursor: pointer; }
      button:disabled { opacity: 0.5; cursor: default; }
      button.primary, a.primary { background: var(--primary-color, #3d7eff); color: #fff; }
      a.primary { border-radius: 8px; padding: 8px 14px; text-decoration: none; }
      button.icon { background: none; padding: 4px; }
      .menu { display: flex; flex-direction: column; padding: 8px 16px; gap: 4px; border-bottom: 1px solid var(--divider-color, rgba(255, 255, 255, 0.08)); }
      .menu button { text-align: left; background: none; }
      textarea { min-height: 72px; resize: vertical; font: inherit; color: inherit; background: var(--secondary-background-color, rgba(255, 255, 255, 0.06)); border: 1px solid var(--divider-color, rgba(255, 255, 255, 0.12)); border-radius: 8px; padding: 8px; }
      .lengths { display: flex; gap: 8px; }
      .lengths button.on { background: var(--primary-color, #3d7eff); color: #fff; }
      .actions { display: flex; gap: 8px; flex-wrap: wrap; }
      .msg { margin: 0; color: var(--secondary-text-color, #bbb); }
      .msg:empty { margin-bottom: -12px; } /* no gap for it */
      .track { margin: 0; font-size: 13px; color: var(--secondary-text-color, #bbb); }
      .hint { margin: 8px 0 0; font-size: 13px; color: var(--secondary-text-color, #bbb); }
      .count { font-size: 18px; font-weight: 600; margin: 0 0 8px; }
      .disclosure p { margin: 0 0 8px; font-size: 13px; line-height: 1.45; }
      .disclosure a { color: var(--primary-color, #3d7eff); }
      .card { margin: 0; }
      .spinner { width: 24px; height: 24px; border: 3px solid rgba(255, 255, 255, 0.2); border-top-color: var(--primary-color, #3d7eff); border-radius: 50%; animation: spin 0.9s linear infinite; }
      @keyframes spin { to { transform: rotate(360deg); } }
    `;
  }
}

if (!customElements.get("litgui-ai-sheet")) customElements.define("litgui-ai-sheet", LitguiAiSheet);
