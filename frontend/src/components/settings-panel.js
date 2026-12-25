/**
 * Settings Panel — panel preferences and about info.
 *
 * Properties:
 *   clickAction: string - "play_now" | "add_to_queue"
 *   queueThumbnails: boolean
 *   browseViewMode: string - "grid" | "list"
 *   aboutInfo: object - { volumioUrl, entityId }
 *   aiSources: array - utils/ai-sources.js sourceRows; aiSourcesLink: { text, href?, label? } on the player's own page
 *
 * Events:
 *   volumio-setting-change: { key: string, value: any }
 *   litgui-ai-source: { id: string, on: boolean }
 */
import { LitElement, html, css } from "lit";
import { live } from "lit/directives/live.js";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import { iconDark } from "../assets/branding/index.js";
import { cloudState, cloudStateLabel, cloudDotClass, dashboardLink, isLinked, pairAllowed, pairBlockedMessage, STALE_PAIR_MESSAGE } from "../utils/cloud-labels.js";
import { PairDraft } from "../utils/pair-draft.js";

// Volumio serves only the active interface: while that is LitGUI, no address leads to Volumio's own settings.
const VOLUMIO_HINT =
  'If that opens LitGUI again, first choose another interface under "Switch active interface" above, and switch back afterwards.';

class VolumioSettingsPanel extends LitElement {
  static get properties() {
    return {
      clickAction: { type: String, attribute: "click-action" },
      queueThumbnails: { type: Boolean, attribute: "queue-thumbnails" },
      browseViewMode: { type: String, attribute: "browse-view-mode" },
      aboutInfo: { type: Object },
      standalone: { type: Boolean },
      uiPort: { type: String, attribute: "ui-port" },
      cloudStatus: { type: Object },
      cloudPairPending: { type: Boolean },
      cloudPairError: { type: String },
      aiSources: { type: Array },
      aiSourcesLink: { type: Object },
      aiSourcesBusy: { type: Boolean },
    };
  }

  static get styles() {
    return css`
      :host {
        display: block;
        padding: var(--volumio-space-lg, 24px);
        max-width: 640px;
      }

      .header {
        margin-bottom: var(--volumio-space-xl, 32px);
      }

      .title {
        font-size: 24px;
        font-weight: 700;
        color: var(--primary-text-color);
      }

      /* ── Sections ──────────────────── */
      .section {
        margin-bottom: var(--volumio-space-xl, 32px);
      }

      .section-title {
        font-size: 13px;
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.5px;
        color: var(--secondary-text-color);
        padding-bottom: 8px;
        border-bottom: 1px solid var(--divider-color, rgba(255, 255, 255, 0.06));
        margin-bottom: var(--volumio-space-md, 16px);
      }

      /* ── Setting row ───────────────── */
      .setting-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 12px 0;
        gap: 16px;
      }

      .setting-row + .setting-row {
        border-top: 1px solid var(--divider-color, rgba(255, 255, 255, 0.04));
      }

      .setting-info {
        flex: 1;
        min-width: 0;
      }

      .setting-label {
        font-size: 15px;
        color: var(--primary-text-color);
        font-weight: 500;
      }

      .setting-desc {
        font-size: 13px;
        color: var(--secondary-text-color);
        margin-top: 2px;
        line-height: 1.4;
      }

      /* ── Toggle switch ─────────────── */
      .toggle {
        position: relative;
        width: 44px;
        height: 24px;
        flex-shrink: 0;
      }

      .toggle input {
        opacity: 0;
        width: 0;
        height: 0;
        position: absolute;
      }

      .toggle-track {
        position: absolute;
        inset: 0;
        border-radius: 12px;
        background: var(--divider-color, rgba(255, 255, 255, 0.2));
        cursor: pointer;
        transition: background 0.2s;
      }

      .toggle input:checked + .toggle-track {
        background: var(--primary-color, #03a9f4);
      }

      .toggle-track::after {
        content: "";
        position: absolute;
        width: 18px;
        height: 18px;
        border-radius: 50%;
        background: #fff;
        top: 3px;
        left: 3px;
        transition: transform 0.2s;
        box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3);
      }

      .toggle input:disabled + .toggle-track {
        opacity: 0.5;
        cursor: default;
      }

      .toggle input:checked + .toggle-track::after {
        transform: translateX(20px);
      }

      /* ── Segmented control ─────────── */
      .segmented {
        display: flex;
        border: 1px solid var(--divider-color, rgba(255, 255, 255, 0.12));
        border-radius: 8px;
        overflow: hidden;
        flex-shrink: 0;
      }

      .seg-btn {
        padding: 6px 16px;
        border: none;
        background: transparent;
        color: var(--secondary-text-color);
        font-size: 13px;
        font-weight: 500;
        cursor: pointer;
        transition: background 0.15s, color 0.15s;
      }

      .seg-btn + .seg-btn {
        border-left: 1px solid var(--divider-color, rgba(255, 255, 255, 0.12));
      }

      .seg-btn.active {
        background: var(--primary-color, #03a9f4);
        color: #fff;
      }

      .seg-btn:hover:not(.active) {
        background: var(--divider-color, rgba(255, 255, 255, 0.08));
        color: var(--primary-text-color);
      }

      /* ── About section ─────────────── */
      .about-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 8px 0;
      }

      .about-row + .about-row {
        border-top: 1px solid var(--divider-color, rgba(255, 255, 255, 0.04));
      }

      .about-key {
        font-size: 14px;
        color: var(--secondary-text-color);
      }

      .about-value {
        font-size: 14px;
        color: var(--primary-text-color);
        font-weight: 500;
        text-align: right;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        max-width: 60%;
      }

      /* ── Volumio System links ──────── */
      .volumio-link-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 12px 0;
        text-decoration: none;
        color: var(--primary-text-color);
        cursor: pointer;
        border-bottom: 1px solid var(--divider-color, rgba(255, 255, 255, 0.04));
        transition: color 0.15s;
      }

      .volumio-link-row:last-child {
        border-bottom: none;
      }

      .volumio-link-row:hover {
        color: var(--primary-color);
      }

      .volumio-link-row .link-icon {
        --mdc-icon-size: 18px;
        opacity: 0.6;
        transition: opacity 0.15s;
      }

      .volumio-link-row:hover .link-icon {
        opacity: 1;
      }

      /* ── About attribution ─────────── */
      .about-attribution {
        display: flex;
        align-items: center;
        gap: 12px;
        padding-top: 12px;
        margin-top: 4px;
        border-top: 1px solid var(--divider-color, rgba(255, 255, 255, 0.04));
        color: var(--secondary-text-color);
        line-height: 1.4;
      }

      .about-attribution .brand-mark {
        width: 36px;
        height: 36px;
        flex-shrink: 0;
      }

      .about-attribution .brand-mark svg {
        width: 100%;
        height: 100%;
        display: block;
      }

      .about-attribution .brand-text {
        display: flex;
        flex-direction: column;
        gap: 2px;
      }

      .about-attribution .brand-name {
        font-size: 14px;
        color: var(--primary-text-color);
      }

      .about-attribution .brand-meta {
        font-size: 12px;
        opacity: 0.7;
      }

      .about-attribution a {
        color: inherit;
        text-decoration: none;
        opacity: 0.85;
        transition: opacity 0.15s;
      }

      .about-attribution a:hover {
        opacity: 1;
        text-decoration: underline;
      }

      .about-sep {
        margin: 0 6px;
        opacity: 0.4;
      }

      /* ── UI switcher dropdown ──────── */
      .ui-switch-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 12px 0;
        gap: 16px;
      }
      .ui-switch-select {
        flex-shrink: 0;
        padding: 8px 12px;
        border-radius: 8px;
        border: 1px solid var(--divider-color, rgba(255, 255, 255, 0.12));
        background: var(--card-background-color, #1e1e1e);
        color: var(--primary-text-color);
        font-size: 14px;
        cursor: pointer;
        min-width: 160px;
      }
      .ui-switch-select:focus {
        outline: none;
        border-color: var(--primary-color, #03a9f4);
      }

      /* ── Cloud pairing ─────────────── */
      .pair-input {
        flex: 1;
        min-width: 0;
        padding: 8px 12px;
        border-radius: 8px;
        border: 1px solid var(--divider-color, rgba(255, 255, 255, 0.12));
        background: var(--card-background-color, #1e1e1e);
        color: var(--primary-text-color);
        font-size: 14px;
      }
      .pair-input:focus {
        outline: none;
        border-color: var(--primary-color, #03a9f4);
      }
      .btn {
        padding: 6px 16px;
        border: none;
        border-radius: 8px;
        background: var(--primary-color, #03a9f4);
        color: #fff;
        font-size: 13px;
        font-weight: 500;
        cursor: pointer;
        flex-shrink: 0;
        transition: background 0.15s, color 0.15s, opacity 0.15s;
      }
      .btn:disabled {
        opacity: 0.4;
        cursor: default;
      }
      .pair-error {
        font-size: 12px;
        color: var(--error-color, #f44336);
        margin-top: 4px;
        line-height: 1.4;
      }
      .status-dot {
        display: inline-block;
        width: 10px;
        height: 10px;
        border-radius: 50%;
        margin-right: 8px;
        flex-shrink: 0;
        vertical-align: middle;
      }
      .dot-grey {
        background: var(--secondary-text-color, #999);
      }
      .dot-green {
        background: #4caf50;
      }
      .dot-amber {
        background: var(--primary-color, #EF9F27);
      }
      .dot-red {
        background: var(--error-color, #f44336);
      }
      .cloud-link {
        color: var(--primary-color, #EF9F27);
        text-decoration: none;
      }
      .cloud-link:hover {
        text-decoration: underline;
      }
    `;
  }

  constructor() {
    super();
    this.clickAction = "play_now";
    this.queueThumbnails = true;
    this.browseViewMode = "grid";
    this.aboutInfo = {};
    this.standalone = false;
    this.uiPort = "";
    this.cloudStatus = null;
    this._pairDraft = new PairDraft();
    this.cloudPairPending = false;
    this.cloudPairError = "";
    this.aiSources = null;
    this.aiSourcesLink = null;
    this.aiSourcesBusy = false;
  }

  render() {
    return html`
      <div class="header">
        <span class="title">Settings</span>
      </div>

      <div class="section">
        <div class="section-title">Behavior</div>

        <div class="setting-row">
          <div class="setting-info">
            <div class="setting-label">Default click action</div>
            <div class="setting-desc">What happens when you click a track</div>
          </div>
          <div class="segmented">
            <button
              class="seg-btn ${this.clickAction === "play_now" ? "active" : ""}"
              @click=${() => this._onChange("clickAction", "play_now")}
            >Play Now</button>
            <button
              class="seg-btn ${this.clickAction === "add_to_queue" ? "active" : ""}"
              @click=${() => this._onChange("clickAction", "add_to_queue")}
            >Add to Queue</button>
          </div>
        </div>
      </div>

      <div class="section">
        <div class="section-title">Appearance</div>

        <div class="setting-row">
          <div class="setting-info">
            <div class="setting-label">Queue thumbnails</div>
            <div class="setting-desc">Show album art in the queue panel</div>
          </div>
          <label class="toggle">
            <input
              type="checkbox"
              .checked=${this.queueThumbnails}
              @change=${(e) => this._onChange("queueThumbnails", e.target.checked)}
            />
            <span class="toggle-track"></span>
          </label>
        </div>

        <div class="setting-row">
          <div class="setting-info">
            <div class="setting-label">Browse view</div>
            <div class="setting-desc">Default layout for browse lists</div>
          </div>
          <div class="segmented">
            <button
              class="seg-btn ${this.browseViewMode === "grid" ? "active" : ""}"
              @click=${() => this._onChange("browseViewMode", "grid")}
            >Grid</button>
            <button
              class="seg-btn ${this.browseViewMode === "list" ? "active" : ""}"
              @click=${() => this._onChange("browseViewMode", "list")}
            >List</button>
          </div>
        </div>
      </div>

      ${this._renderAiSources()}

      ${this.standalone ? html`
        <div class="section">
          <div class="section-title">User Interface</div>
          <div class="ui-switch-row">
            <div class="setting-info">
              <div class="setting-label">Switch active interface</div>
              <div class="setting-desc">Change which UI Volumio serves. The page will reload after switching.</div>
            </div>
            <select class="ui-switch-select" @change=${this._onUiSwitch}>
              <option value="" selected disabled>Switch to…</option>
              <option value="litgui">LitGUI</option>
              <option value="manifest">Manifest</option>
              <option value="contemporary">Contemporary</option>
              <option value="classic">Classic</option>
            </select>
          </div>
        </div>
      ` : ""}

      ${this.standalone ? html`
        <div class="section">
          <div class="section-title">Cloud</div>
          <div class="setting-row">
            <div class="setting-info">
              <div class="setting-label"><span class="status-dot ${this._cloudDotClass()}"></span>Remote access</div>
              <div class="setting-desc">${this._cloudStateLabel()}</div>
              ${this._renderDashboardLink()}
              ${isLinked(this.cloudStatus) ? this._renderLinked() : ""}
            </div>
          </div>
          ${this._waitsForCode() && this._framed() ? html`
            <div class="setting-desc pair-framed">Pairing is off while LitGUI is shown inside another page. <a class="cloud-link" href=${window.location.href} target="_blank" rel="noopener noreferrer">Open LitGUI in its own tab</a> to enter the code.</div>
          ` : this._waitsForCode() && this.cloudStatus.linkOpen === false ? html`
            <div class="setting-desc link-closed">Linking is off. To link this player to your account, open <a class="cloud-link" href="${this.aboutInfo.volumioUrl || ""}/plugin/user_interface-litgui" target="_blank" rel="noopener noreferrer">LitGUI's settings in Volumio</a>, choose "Allow linking for 10 minutes" and come back here with the pairing code from your dashboard. ${VOLUMIO_HINT}</div>
          ` : this._waitsForCode() ? html`
            <div class="setting-row">
              <input
                class="pair-input"
                type="text"
                placeholder="Pairing code"
                .value=${this._pairDraft.code}
                @input=${this._onPairInput}
              />
              <button
                class="btn"
                ?disabled=${this.cloudPairPending || !pairAllowed(this.cloudStatus) || !(this._pairDraft.canSubmit() || this._pairDraft.needsConfirmation(this.cloudStatus))}
                @click=${this._onPairClick}
              >${this._pairDraft.needsConfirmation(this.cloudStatus) ? this._pairConfirmLabel() : "Pair"}</button>
            </div>
            ${this._pairDraft.needsConfirmation(this.cloudStatus) ? html`
              <div class="setting-desc">This code will be sent to ${this._pairServerHost() || "the LitGUI server this device is set up for"}. Pair only if it came from that server's dashboard.</div>
            ` : pairBlockedMessage(this.cloudStatus) ? html`
              <div class="setting-desc pair-blocked">${pairBlockedMessage(this.cloudStatus)}</div>
            ` : ""}
            ${this.cloudPairError ? html`
              <div class="pair-error">${this.cloudPairError}</div>
            ` : ""}
          ` : ""}
        </div>
      ` : ""}

      ${this.aboutInfo.volumioUrl && this.standalone && this.uiPort === "7777" ? html`
        <div class="section">
          <div class="section-title">Volumio System</div>
          <a class="volumio-link-row" href="${this.aboutInfo.volumioUrl}/plugin/miscellanea-my_music" target="_blank" rel="noopener noreferrer">
            <span>Sources</span>
            <litgui-icon class="link-icon" icon="mdi:open-in-new"></litgui-icon>
          </a>
          <a class="volumio-link-row" href="${this.aboutInfo.volumioUrl}/plugin/audio_interface-alsa_controller" target="_blank" rel="noopener noreferrer">
            <span>Playback Options</span>
            <litgui-icon class="link-icon" icon="mdi:open-in-new"></litgui-icon>
          </a>
          <a class="volumio-link-row" href="${this.aboutInfo.volumioUrl}/plugin/system_controller-network" target="_blank" rel="noopener noreferrer">
            <span>Network</span>
            <litgui-icon class="link-icon" icon="mdi:open-in-new"></litgui-icon>
          </a>
          <a class="volumio-link-row" href="${this.aboutInfo.volumioUrl}/plugin-manager" target="_blank" rel="noopener noreferrer">
            <span>Plugins</span>
            <litgui-icon class="link-icon" icon="mdi:open-in-new"></litgui-icon>
          </a>
          <a class="volumio-link-row" href="${this.aboutInfo.volumioUrl}/plugin/system_controller-system" target="_blank" rel="noopener noreferrer">
            <span>System</span>
            <litgui-icon class="link-icon" icon="mdi:open-in-new"></litgui-icon>
          </a>
        </div>
      ` : ""}

      <div class="section">
        <div class="section-title">About</div>
        ${this.aboutInfo.volumioUrl ? html`
          <div class="about-row">
            <span class="about-key">Volumio URL</span>
            <span class="about-value">${this.aboutInfo.volumioUrl}</span>
          </div>
        ` : ""}
        ${this.aboutInfo.entityId ? html`
          <div class="about-row">
            <span class="about-key">Entity</span>
            <span class="about-value">${this.aboutInfo.entityId}</span>
          </div>
        ` : ""}
        <div class="about-attribution">
          <div class="brand-mark">${unsafeHTML(iconDark)}</div>
          <div class="brand-text">
            <div class="brand-name">LitGUI for Volumio</div>
            <div class="brand-meta">
              v${this.aboutInfo.version || "unknown"}<span class="about-sep">·</span><a href="https://litgui.com" target="_blank" rel="noopener noreferrer">litgui.com</a>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  // Shown only while AI playlists are available on this player.
  _renderAiSources() {
    const link = this.aiSourcesLink;
    if (!this.aiSources && !link) return "";
    return html`
      <div class="section ai-sources">
        <div class="section-title">AI playlists</div>
        <div class="setting-label">Sources</div>
        <div class="setting-desc">${link ? link.text : "The music AI playlists may use. A change applies to the next playlist."}</div>
        ${link?.href ? html`<div class="setting-desc"><a class="cloud-link" href=${link.href} target="_blank" rel="noopener noreferrer">${link.label}</a></div>` : ""}
        ${(this.aiSources || []).map((s) => html`
          <div class="setting-row">
            <div class="setting-info">
              <div class="setting-label">${s.name}</div>
              ${!s.available ? html`<div class="setting-desc">Not available right now</div>` : s.last ? html`<div class="setting-desc">One source stays on</div>` : ""}
            </div>
            ${s.available ? html`<label class="toggle">
              <input
                type="checkbox"
                aria-label=${s.name}
                .checked=${live(s.on)}
                ?disabled=${this.aiSourcesBusy || s.last}
                @change=${(e) => this._onAiSource(s.id, e.target.checked)}
              />
              <span class="toggle-track"></span>
            </label>` : ""}
          </div>
        `)}
      </div>
    `;
  }

  _onAiSource(id, on) {
    this.dispatchEvent(new CustomEvent("litgui-ai-source", { detail: { id, on }, bubbles: true, composed: true }));
  }

  _onChange(key, value) {
    this.dispatchEvent(new CustomEvent("volumio-setting-change", {
      detail: { key, value },
      bubbles: true, composed: true,
    }));
  }

  _onUiSwitch(e) {
    const value = e.target.value;
    if (!value) return;
    const LABELS = {
      litgui: "LitGUI",
      manifest: "Manifest",
      contemporary: "Contemporary",
      classic: "Classic",
    };
    this.dispatchEvent(new CustomEvent("volumio-set-ui", {
      detail: { value, label: LABELS[value] || value },
      bubbles: true, composed: true,
    }));
    // Reset the select back to the prompt so re-selecting the same UI
    // still fires a change event next time.
    e.target.value = "";
  }

  // T70: one label/dot table (utils/cloud-labels.js, §8.2 of T70-DESIGN.md): starting,
  // unsupported, server_mismatch, "verifying with server", and user copy for claim failures.
  _cloudState() {
    return cloudState(this.cloudStatus);
  }

  _cloudStateLabel() {
    return cloudStateLabel(this.cloudStatus);
  }

  _cloudDotClass() {
    return cloudDotClass(this.cloudStatus);
  }

  // The player doesn't know whose account it is linked to; the dashboard does. So the page shows what
  // the dashboard calls it, and what to do when it isn't there.
  _renderLinked() {
    const { name, deviceId } = this.cloudStatus;
    return html`
      <div class="setting-desc linked-as">On the dashboard: ${name ? html`"${name}", ` : ""}ID ${deviceId}</div>
      <div class="setting-desc linked-hint">Not on your dashboard? Then this player is linked to someone else's account: uninstall LitGUI in Volumio → Plugins, install it again and link it to yours. ${VOLUMIO_HINT} To end your own link, remove the player on the dashboard.</div>
    `;
  }

  _waitsForCode() {
    return !isLinked(this.cloudStatus) && (this._cloudState() === "idle" || this._cloudState() === "error");
  }

  // A page around this one can hide it and take the user's clicks and typing, so no code is entered
  // in a frame. The plugin's own server forbids framing by header; Volumio's :3000, which serves the
  // same files, does not.
  _framed() {
    return window.top !== window.self;
  }

  // T59 PC-8: a link to the dashboard of the server this device is set up for, in every state. The
  // origin is the plugin's `apiBase` (root's api-base file), not the status's service-written
  // `origin`; nothing when there is no valid https apiBase (older plugin, service unavailable).
  _renderDashboardLink() {
    const link = dashboardLink(this.cloudStatus && this.cloudStatus.apiBase);
    if (!link) return "";
    return html`
      <div class="setting-desc"><a class="cloud-link dashboard-link" href=${link.href} target="_blank" rel="noopener noreferrer">Open your LitGUI dashboard on ${link.host}</a></div>
    `;
  }

  // T59 P4: the server the pairing confirmation names is the host of the plugin's `apiBase` (root's
  // api-base file), like the dashboard link, never the service-written `origin`; null without a
  // valid apiBase (older plugin), and the text then names no host. The draft's own origin logic is
  // unchanged: /api/pair still refuses unless the service's origin equals root's api-base.
  _pairServerHost() {
    const link = dashboardLink(this.cloudStatus && this.cloudStatus.apiBase);
    return link ? link.host : null;
  }

  _pairConfirmLabel() {
    const host = this._pairServerHost();
    return host ? `Pair with ${host}` : "Confirm and pair";
  }

  // T70 round 3 (A): a draft belongs to the server whose origin was shown when it was typed. A new
  // origin, or the plugin's "stale" answer, clears it: the code must come from the new server.
  willUpdate(changed) {
    if (changed.has("cloudStatus")) this._pairDraft.observe(this.cloudStatus);
    if (changed.has("cloudPairError") && this.cloudPairError === STALE_PAIR_MESSAGE) this._pairDraft.clear();
  }

  _onPairInput(e) {
    // _pairCode is deliberately not reactive — the click handler reads it
    // directly. Only the empty/non-empty flip needs a render, because it
    // gates the Pair button's disabled state.
    // T70 round 2 (#9): the draft captures the shown API origin when entry starts.
    const wasEmpty = !this._pairDraft.code.trim();
    this._pairDraft.input(e.target.value, this.cloudStatus);
    if (wasEmpty !== !this._pairDraft.code.trim()) this.requestUpdate();
  }

  // T70 round 5: a draft typed while no server was shown is sent only after this click confirms the
  // server the button names; it never silently takes the latest polled origin.
  _onPairClick() {
    // T70-L round 3/4: the same gate as the button, on the LATEST status: only a device waiting for
    // a code (idle / error) that names its server gets one, even for a draft that captured an
    // origin from an earlier poll, and also for a click that lands before the re-render.
    if (!pairAllowed(this.cloudStatus)) return;
    this._pairDraft.confirm(this.cloudStatus);
    const detail = this._pairDraft.submit();
    if (!detail) return;
    this.requestUpdate();
    this.dispatchEvent(new CustomEvent("volumio-cloud-pair", {
      detail,
      bubbles: true, composed: true,
    }));
  }
}

customElements.define("volumio-settings-panel", VolumioSettingsPanel);
