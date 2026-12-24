/**
 * Top Bar — persistent navigation bar at top of panel.
 *
 * Properties:
 *   activeView: string - current active view key
 *   breadcrumb: array - breadcrumb segments [{label, path}]
 *   showBackButton: boolean
 *   narrow: boolean - narrow viewport
 *   devices: array - HA's or the phone app's players [{ config_entry_id, name, available, disabled?, note?, key? }];
 *     empty on the LAN page and in the cloud. `disabled`: it can't be picked now, `note` says why;
 *     `key`: what it keeps when its id changes (default: the id)
 *   activeDeviceId: string
 *   allPlayers: boolean - phone app: the menu is always there, and ends with "All players…"
 *
 * Events:
 *   volumio-navigate: { view, path }
 *   volumio-toggle-nav: {}
 *   volumio-toggle-queue: {}
 *   volumio-search-focus: {}
 *   volumio-back: {}
 *   volumio-device-change: { config_entry_id }
 *   volumio-device-menu: {}   (allPlayers) the menu was opened
 *   volumio-all-players: {}   (allPlayers) "All players…" was picked
 */
import { LitElement, html, css } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { safeGet, safeSet } from "../utils/storage-utils.js";

const TABS = [
  { key: "now-playing", label: "Now Playing" },
  { key: "browse", label: "Browse" },
  { key: "playlists", label: "Playlists" },
  { key: "favorites", label: "Favorites" },
];

class VolumioTopBar extends LitElement {
  static get properties() {
    return {
      activeView: { type: String, attribute: "active-view" },
      breadcrumb: { type: Array },
      showBackButton: { type: Boolean, attribute: "show-back-button" },
      narrow: { type: Boolean },
      mobile: { type: Boolean },
      searchQuery: { type: String, attribute: "search-query" },
      devices: { type: Array },
      activeDeviceId: { type: String, attribute: "active-device-id" },
      allPlayers: { type: Boolean, reflect: true, attribute: "all-players" },
      _searchValue: { type: String, state: true },
      _searchFocused: { type: Boolean, state: true },
      // Reflected: the host is raised above the player bar only while the menu is open.
      _deviceMenuOpen: { type: Boolean, reflect: true, attribute: "menu-open" },
      _menuTop: { type: Number, state: true },
      _mobileSearchOpen: { type: Boolean, state: true },
    };
  }

  static get styles() {
    return css`
      :host {
        display: block;
        position: relative;
        z-index: 100;
      }

      /* Player menu open: above the player bar (100, later in the DOM), which the menu can reach
         down over on a short screen. Closed, the player bar's own popovers (mini-player volume and
         More) stay on top. */
      :host([menu-open]) {
        z-index: 101;
      }

      .topbar {
        display: flex;
        align-items: center;
        height: var(--volumio-topbar-height, 48px);
        padding: 0 var(--volumio-space-sm, 8px);
        background: var(--card-background-color, #1e1e1e);
        border-bottom: 1px solid var(--divider-color, rgba(255,255,255,0.12));
        gap: var(--volumio-space-xs, 4px);
      }

      .icon-btn {
        width: 40px;
        height: 40px;
        border-radius: 8px;
        border: none;
        background: transparent;
        color: var(--primary-text-color);
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        padding: 0;
      }

      .icon-btn:hover {
        background: var(--divider-color, rgba(255,255,255,0.08));
      }

      litgui-icon {
        --mdc-icon-size: 24px;
      }

      .tabs {
        display: flex;
        gap: 2px;
        flex-shrink: 0;
      }

      .tab {
        padding: 6px 14px;
        border-radius: 6px;
        border: none;
        background: transparent;
        color: var(--secondary-text-color, #aaa);
        font-size: 14px;
        font-weight: 500;
        cursor: pointer;
        transition: background 0.15s, color 0.15s;
        white-space: nowrap;
      }

      .tab:hover {
        background: var(--divider-color, rgba(255,255,255,0.08));
        color: var(--primary-text-color);
      }

      .tab.active {
        background: var(--primary-color, #03a9f4);
        color: #fff;
      }

      .spacer {
        flex: 1;
      }

      .search-field {
        display: flex;
        align-items: center;
        background: var(--primary-background-color, #121212);
        border: 1px solid var(--divider-color, rgba(255,255,255,0.12));
        border-radius: 20px;
        padding: 0 12px;
        height: 34px;
        min-width: 180px;
        max-width: 300px;
        flex-shrink: 1;
        gap: 6px;
        cursor: text;
      }

      .search-field litgui-icon {
        --mdc-icon-size: 18px;
        color: var(--secondary-text-color);
        flex-shrink: 0;
      }

      .search-field input {
        flex: 1;
        border: none;
        background: transparent;
        color: var(--primary-text-color);
        font-size: 13px;
        outline: none;
        min-width: 0;
      }

      .search-field input::placeholder {
        color: var(--secondary-text-color, #888);
      }

      .search-field input:disabled {
        opacity: 0.6;
        cursor: not-allowed;
      }

      .search-clear {
        width: 20px;
        height: 20px;
        border-radius: 50%;
        border: none;
        background: var(--secondary-text-color, #888);
        color: var(--primary-background-color, #121212);
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 0;
        flex-shrink: 0;
        font-size: 12px;
        font-weight: 700;
        line-height: 1;
      }

      .search-clear:hover {
        background: var(--primary-text-color);
      }

      .recent-searches {
        position: absolute;
        top: 100%;
        right: 0;
        left: 0;
        margin: 0 var(--volumio-space-sm, 8px);
        background: var(--card-background-color, #1e1e1e);
        border: 1px solid var(--divider-color, rgba(255, 255, 255, 0.12));
        border-radius: 8px;
        box-shadow: 0 4px 16px rgba(0, 0, 0, 0.4);
        padding: var(--volumio-space-sm, 8px);
        z-index: 110;
        max-width: 320px;
        margin-left: auto;
      }

      .recent-label {
        font-size: 11px;
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.5px;
        color: var(--secondary-text-color);
        padding: 4px 8px;
      }

      .recent-chips {
        display: flex;
        flex-wrap: wrap;
        gap: 4px;
        padding: 4px;
      }

      .recent-chip {
        padding: 4px 12px;
        border-radius: 14px;
        border: 1px solid var(--divider-color, rgba(255, 255, 255, 0.12));
        background: transparent;
        color: var(--primary-text-color);
        font-size: 13px;
        cursor: pointer;
        transition: background 0.15s;
      }

      .recent-chip:hover {
        background: var(--divider-color, rgba(255, 255, 255, 0.08));
      }

      .breadcrumb-row {
        display: flex;
        align-items: center;
        height: var(--volumio-breadcrumb-height, 32px);
        padding: 0 var(--volumio-space-md, 16px);
        background: var(--card-background-color, #1e1e1e);
        border-bottom: 1px solid var(--divider-color, rgba(255,255,255,0.06));
        font-size: 13px;
        color: var(--secondary-text-color);
        gap: 4px;
        overflow: hidden;
      }

      .device-selector {
        position: relative;
        flex-shrink: 1;
        min-width: 0;
      }

      .device-toggle,
      .device-single {
        display: flex;
        align-items: center;
        gap: 6px;
        height: 40px;
        max-width: 220px;
        padding: 0 8px 0 10px;
        border: none;
        border-radius: 8px;
        background: transparent;
        color: var(--primary-text-color);
        font-size: 13px;
        font-weight: 500;
      }

      .device-toggle {
        cursor: pointer;
      }

      .device-toggle:hover {
        background: var(--divider-color, rgba(255,255,255,0.08));
      }

      .device-toggle litgui-icon {
        --mdc-icon-size: 18px;
        flex-shrink: 0;
      }

      .device-name {
        min-width: 0;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }

      .device-dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        flex-shrink: 0;
        background: var(--secondary-text-color, #999);
      }

      .device-dot.online {
        background: #4caf50;
      }

      .topbar.mobile .device-toggle,
      .topbar.mobile .device-single {
        height: 44px;
        max-width: 34vw;
        padding: 0 4px 0 8px;
      }

      /* Room for the player picker: Now Playing keeps its icon only. */
      .topbar.mobile.with-devices .mobile-quick-btn span {
        display: none;
      }

      .device-menu {
        position: absolute;
        top: calc(100% + 4px);
        right: 0;
        min-width: 200px;
        background: var(--card-background-color, #1e1e1e);
        border: 1px solid var(--divider-color, rgba(255,255,255,0.12));
        border-radius: 8px;
        box-shadow: 0 4px 16px rgba(0,0,0,0.4);
        padding: 4px;
        z-index: 110;
        box-sizing: border-box;
        /* Fallback; the inline style caps it at the viewport height left below the toggle. */
        max-height: calc(100vh - 64px);
        overflow-y: auto;
        overscroll-behavior: contain;
      }

      .device-menu-item {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 8px 12px;
        border: none;
        background: transparent;
        color: var(--primary-text-color);
        width: 100%;
        text-align: left;
        font-size: 13px;
        cursor: pointer;
        border-radius: 6px;
      }

      .device-menu-item:hover {
        background: var(--divider-color, rgba(255,255,255,0.08));
      }

      .device-menu-item.active {
        font-weight: 600;
      }

      .device-menu-item litgui-icon {
        --mdc-icon-size: 18px;
        color: var(--primary-color, #03a9f4);
        flex-shrink: 0;
      }

      .device-menu-item .device-menu-spacer {
        width: 18px;
        flex-shrink: 0;
      }

      .device-menu-item .device-menu-name {
        flex: 1;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }

      .device-menu-item[aria-disabled="true"] {
        cursor: default;
        color: var(--secondary-text-color);
      }

      .device-menu-item[aria-disabled="true"]:hover {
        background: transparent;
      }

      .device-menu-text {
        flex: 1;
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: 2px;
      }

      .device-menu-note {
        font-size: 11px;
        font-weight: 400;
        color: var(--secondary-text-color);
        overflow-wrap: anywhere;
      }

      .device-menu-item.all {
        border-top: 1px solid var(--divider-color, rgba(255,255,255,0.12));
        border-radius: 0 0 6px 6px;
      }

      :host([all-players]) .device-menu {
        width: max-content;
        max-width: min(320px, calc(100vw - 16px));
      }

      :host([all-players]) .device-menu-item {
        min-height: 44px;
      }

      .breadcrumb-segment {
        cursor: pointer;
        color: var(--secondary-text-color);
        text-decoration: none;
        white-space: nowrap;
      }

      .breadcrumb-segment:hover {
        color: var(--primary-text-color);
        text-decoration: underline;
      }

      .breadcrumb-segment.current {
        color: var(--primary-text-color);
        font-weight: 600;
        cursor: default;
      }

      .breadcrumb-segment.current:hover {
        text-decoration: none;
      }

      .breadcrumb-sep {
        color: var(--secondary-text-color);
        opacity: 0.5;
        flex-shrink: 0;
      }

      @media (max-width: 768px) {
        .search-field {
          min-width: 120px;
        }
        .tab {
          padding: 6px 10px;
          font-size: 13px;
        }
      }

      /* ── Mobile top-bar (T48 Phase 1b) ─────────── */
      .topbar.mobile {
        display: flex;
        align-items: center;
        height: var(--volumio-topbar-height, 48px);
        padding: 0 var(--volumio-space-sm, 8px);
        background: var(--card-background-color, #1e1e1e);
        border-bottom: 1px solid var(--divider-color, rgba(255, 255, 255, 0.12));
        gap: var(--volumio-space-xs, 4px);
      }

      .topbar.mobile .icon-btn {
        width: 44px;
        height: 44px;
      }

      .mobile-quick-btn {
        display: flex;
        align-items: center;
        gap: 6px;
        min-height: 44px;
        padding: 0 12px;
        border: none;
        background: transparent;
        color: var(--primary-text-color);
        font-size: 14px;
        font-weight: 500;
        cursor: pointer;
        border-radius: 8px;
        white-space: nowrap;
      }
      .mobile-quick-btn:hover {
        background: var(--divider-color, rgba(255, 255, 255, 0.08));
      }
      .mobile-quick-btn.active {
        color: var(--primary-color, #03a9f4);
      }
      .mobile-quick-btn litgui-icon {
        --mdc-icon-size: 22px;
      }

      .mobile-search-row {
        display: flex;
        flex-direction: column;
        gap: 8px;
        padding: 8px 12px;
        background: var(--card-background-color, #1e1e1e);
        border-bottom: 1px solid var(--divider-color, rgba(255, 255, 255, 0.12));
      }

      .mobile-search-row .search-field {
        height: 44px;
        min-width: 0;
        max-width: none;
        flex: 1;
        border-radius: 22px;
        padding: 0 14px;
      }

      .mobile-search-row .search-field input {
        font-size: 16px; /* prevent iOS zoom-on-focus */
      }

      .mobile-search-row .search-clear {
        width: 32px;
        height: 32px;
        font-size: 14px;
      }

      .mobile-recent {
        padding: 4px 0;
      }

      .mobile-recent .recent-label {
        font-size: 11px;
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.5px;
        color: var(--secondary-text-color);
        padding: 4px 4px;
      }

      .mobile-recent .recent-chips {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
        padding: 4px 0;
      }

      .mobile-recent .recent-chip {
        min-height: 44px;
        padding: 8px 16px;
        border-radius: 22px;
        border: 1px solid var(--divider-color, rgba(255, 255, 255, 0.12));
        background: transparent;
        color: var(--primary-text-color);
        font-size: 14px;
        cursor: pointer;
      }
      .mobile-recent .recent-chip:hover {
        background: var(--divider-color, rgba(255, 255, 255, 0.08));
      }
    `;
  }

  constructor() {
    super();
    this.activeView = "now-playing";
    this.breadcrumb = [];
    this.showBackButton = false;
    this.narrow = false;
    this.mobile = false;
    this.searchQuery = "";
    this.devices = [];
    this.activeDeviceId = "";
    this.allPlayers = false;
    this._searchValue = "";
    this._searchFocused = false;
    this._deviceMenuOpen = false;
    this._shownRows = [];
    this._mobileSearchOpen = false;
    this._debounceTimer = null;
    // Resilient against corrupt/quota-exceeded localStorage (issue #40)
    let recent = [];
    try {
      recent = JSON.parse(safeGet("volumio-recent-searches", "[]"));
      if (!Array.isArray(recent)) recent = [];
    } catch {
      recent = [];
    }
    this._recentSearches = recent;
    this._onDocClick = this._onDocClick.bind(this);
  }

  connectedCallback() {
    super.connectedCallback();
    document.addEventListener("click", this._onDocClick);
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    document.removeEventListener("click", this._onDocClick);
  }

  _onDocClick(e) {
    if (!this._deviceMenuOpen) return;
    // Close the device menu when clicking outside the host element.
    const path = e.composedPath ? e.composedPath() : [];
    if (!path.includes(this)) {
      this._setDeviceMenu(false);
    }
  }

  render() {
    if (this.mobile) return this._renderMobile();
    return html`
      <div class="topbar">
        <button
          class="icon-btn"
          @click=${this._toggleNav}
          title="Toggle navigation"
          aria-label="Toggle navigation sidebar"
        >
          <litgui-icon icon="mdi:menu"></litgui-icon>
        </button>

        ${this.showBackButton ? html`
          <button
            class="icon-btn"
            @click=${this._goBack}
            title="Back"
            aria-label="Go back"
          >
            <litgui-icon icon="mdi:arrow-left"></litgui-icon>
          </button>
        ` : ""}

        <div class="tabs">
          ${TABS.map(tab => html`
            <button
              class="tab ${this.activeView === tab.key ? "active" : ""}"
              @click=${() => this._navigate(tab.key)}
            >
              ${tab.label}
            </button>
          `)}
        </div>

        <div class="spacer"></div>

        <div class="search-field" @click=${this._focusSearch} title="Search music">
          <litgui-icon icon="mdi:magnify"></litgui-icon>
          <input
            type="text"
            placeholder="Search..."
            aria-label="Search music"
            .value=${this._searchValue}
            @input=${this._onSearchInput}
            @focus=${this._onSearchFieldFocus}
            @blur=${this._onSearchFieldBlur}
            @keydown=${this._onSearchKeydown}
          />
          ${this._searchValue ? html`
            <button class="search-clear" @click=${this._clearSearch} title="Clear search" aria-label="Clear search">✕</button>
          ` : ""}
        </div>

        ${this._searchFocused && !this._searchValue && this._recentSearches.length > 0 ? html`
          <div class="recent-searches">
            <div class="recent-label">Recent</div>
            <div class="recent-chips">
              ${this._recentSearches.slice(0, 10).map(q => html`
                <button class="recent-chip" @mousedown=${(e) => { e.preventDefault(); this._useRecentSearch(q); }}>${q}</button>
              `)}
            </div>
          </div>
        ` : ""}

        <button
          class="icon-btn"
          @click=${this._toggleQueue}
          title="Toggle queue"
          aria-label="Toggle queue panel"
        >
          <litgui-icon icon="mdi:playlist-music"></litgui-icon>
        </button>

        ${this._renderDeviceSelector()}
      </div>

      ${this.breadcrumb.length > 0 ? this._renderBreadcrumb() : ""}
    `;
  }

  _renderMobile() {
    // Reuse the existing search markup, handlers (_onSearchInput, _onSearchKeydown,
    // _clearSearch, _executeSearch, _useRecentSearch) and _recentSearches state.
    // No duplicated logic — only the chrome shape differs from desktop.
    const withDevices = Array.isArray(this.devices) && this.devices.length > 0;
    return html`
      <div class="topbar mobile ${withDevices ? "with-devices" : ""}">
        <button
          class="icon-btn"
          @click=${this._toggleNav}
          title="Toggle navigation"
          aria-label="Toggle navigation sidebar"
        >
          <litgui-icon icon="mdi:menu"></litgui-icon>
        </button>

        <button
          class="mobile-quick-btn ${this.activeView === "now-playing" ? "active" : ""}"
          @click=${() => this._navigate("now-playing")}
          title="Now Playing"
          aria-label="Now Playing"
        >
          <litgui-icon icon="mdi:music-note"></litgui-icon>
          <span>Now Playing</span>
        </button>

        <div class="spacer"></div>

        <button
          class="icon-btn"
          @click=${this._toggleMobileSearch}
          title="Search"
          aria-label="Toggle search"
          aria-expanded=${this._mobileSearchOpen ? "true" : "false"}
        >
          <litgui-icon icon="mdi:magnify"></litgui-icon>
        </button>

        <button
          class="icon-btn"
          @click=${this._toggleQueue}
          title="Toggle queue"
          aria-label="Toggle queue panel"
        >
          <litgui-icon icon="mdi:playlist-music"></litgui-icon>
        </button>

        ${this._renderDeviceSelector()}
      </div>

      ${this._mobileSearchOpen ? html`
        <div class="mobile-search-row">
          <div class="search-field" @click=${this._focusSearch}>
            <litgui-icon icon="mdi:magnify"></litgui-icon>
            <input
              type="text"
              placeholder="Search..."
              aria-label="Search music"
              .value=${this._searchValue}
              @input=${this._onSearchInput}
              @focus=${this._onSearchFieldFocus}
              @blur=${this._onSearchFieldBlur}
              @keydown=${this._onSearchKeydown}
            />
            <button
              class="search-clear"
              @click=${() => { this._clearSearch(); this._mobileSearchOpen = false; }}
              title="Close search"
              aria-label="Close search"
            >✕</button>
          </div>
          ${!this._searchValue && this._recentSearches.length > 0 ? html`
            <div class="mobile-recent">
              <div class="recent-label">Recent</div>
              <div class="recent-chips">
                ${this._recentSearches.slice(0, 10).map(q => html`
                  <button
                    class="recent-chip"
                    @mousedown=${(e) => { e.preventDefault(); this._useRecentSearch(q); this._mobileSearchOpen = false; }}
                  >${q}</button>
                `)}
              </div>
            </div>
          ` : ""}
        </div>
      ` : ""}
    `;
  }

  _toggleMobileSearch() {
    const opening = !this._mobileSearchOpen;
    this._mobileSearchOpen = opening;
    if (opening) {
      this.updateComplete.then(() => {
        const input = this.shadowRoot?.querySelector(".mobile-search-row .search-field input");
        if (input) input.focus();
      });
    }
  }

  /**
   * HA player picker, desktop and mobile: the active player's name with its online/offline dot.
   * Two or more players: a menu listing every player (one per config entry) with its dot. One
   * player: just its name and dot, no menu. No players (LAN, cloud): nothing. In the phone app one
   * player has the menu too, as it leads to the player list.
   */
  _renderDeviceSelector() {
    const devices = Array.isArray(this.devices) ? this.devices : [];
    if (devices.length === 0) return "";
    const active = devices.find((d) => d.config_entry_id === this.activeDeviceId)
      || devices[0];
    const nameOf = (d) => d.name || d.config_entry_id;
    const availability = (d) => (d.available ? "online" : "offline");
    const dot = (d) => html`<span class="device-dot ${availability(d)}" aria-hidden="true"></span>`;
    if (devices.length === 1 && !this.allPlayers) {
      return html`
        <div class="device-selector">
          <div class="device-single" title="${nameOf(active)} (${availability(active)})">
            ${dot(active)}<span class="device-name">${nameOf(active)}</span>
          </div>
        </div>
      `;
    }
    return html`
      <div class="device-selector" @keydown=${this._onPickerKeydown}>
        <button
          class="device-toggle"
          @click=${this._toggleDeviceMenu}
          title="Player: ${nameOf(active)} — switch"
          aria-label="Switch Volumio player (current: ${nameOf(active)}, ${availability(active)})"
          aria-haspopup="listbox"
          aria-expanded=${this._deviceMenuOpen ? "true" : "false"}
        >
          ${dot(active)}<span class="device-name">${nameOf(active)}</span>
          <litgui-icon icon="mdi:chevron-down"></litgui-icon>
        </button>
        ${this._deviceMenuOpen ? html`
          <div
            class="device-menu"
            role="listbox"
            style=${this._menuTop
              ? `max-height: max(96px, calc(100vh - ${this._menuTop}px)); max-height: max(96px, calc(100dvh - ${this._menuTop}px))`
              : ""}
          >
            ${repeat(this._menuRows(), (row) => row.key, ({ key, d }) => {
              const isActive = d.config_entry_id === this.activeDeviceId;
              return html`
                <button
                  class="device-menu-item ${isActive ? "active" : ""}"
                  role="option"
                  tabindex="-1"
                  data-id=${key}
                  aria-selected=${isActive ? "true" : "false"}
                  aria-disabled=${d.disabled ? "true" : "false"}
                  aria-label="${nameOf(d)}, ${availability(d)}${d.note ? `, ${d.note}` : ""}"
                  @click=${() => this._selectDevice(key)}
                >
                  ${isActive
                    ? html`<litgui-icon icon="mdi:check"></litgui-icon>`
                    : html`<span class="device-menu-spacer"></span>`}
                  ${dot(d)}
                  ${d.note
                    ? html`<span class="device-menu-text"><span class="device-menu-name">${nameOf(d)}</span><span class="device-menu-note">${d.note}</span></span>`
                    : html`<span class="device-menu-name">${nameOf(d)}</span>`}
                </button>
              `;
            })}
            ${this.allPlayers ? html`
              <button class="device-menu-item all" role="option" tabindex="-1" aria-selected="false" @click=${this._showAllPlayers}>
                <span class="device-menu-spacer"></span>
                <span class="device-menu-name">All players…</span>
              </button>
            ` : ""}
          </div>
        ` : ""}
      </div>
    `;
  }

  /**
   * The menu's rows, each tied to its player by `key`, so that a press never ends on another one. In the app
   * the list changes while the menu is open: the rows stay where they are, new players go at the end and one
   * that is gone says so.
   */
  _menuRows() {
    const rows = (this.devices || []).map((d) => ({ key: d.key || d.config_entry_id, d }));
    if (!this.allPlayers) return rows;
    const now = new Map(rows.map((row) => [row.key, row]));
    const kept = this._shownRows.map((was) => now.get(was.key)
      || { key: was.key, d: { ...was.d, available: false, disabled: true, note: "No longer on the list" } });
    const shown = new Set(kept.map((row) => row.key));
    this._shownRows = [...kept, ...rows.filter((row) => !shown.has(row.key))];
    return this._shownRows;
  }

  _toggleDeviceMenu(e) {
    e.stopPropagation();
    this._setDeviceMenu(!this._deviceMenuOpen);
  }

  /**
   * Open or close the player menu; `focus` ("active" | "first" | "last" | "toggle") moves focus
   * once rendered. The menu is capped at the viewport height left below the toggle, in viewport
   * units, so the cap follows the viewport while the menu stays open (a shrink, a rotation) and
   * every player stays reachable (it scrolls).
   */
  _setDeviceMenu(open, focus = null) {
    if (open) {
      const toggle = this.shadowRoot?.querySelector(".device-toggle");
      this._menuTop = Math.ceil((toggle ? toggle.getBoundingClientRect().bottom : 48) + 12);
    }
    if (open && !this._deviceMenuOpen) {
      this._shownRows = [];
      if (this.allPlayers) this._emitPlain("volumio-device-menu");
    }
    this._deviceMenuOpen = open;
    if (focus) this.updateComplete.then(() => this._focusPicker(focus));
  }

  /**
   * Open the player menu with focus on the active player, the same way keyboard activation of the
   * picker does (the offline screen's "Switch device" uses it). false when there is no menu (fewer
   * than two players).
   */
  openDeviceMenu() {
    if (!this.shadowRoot?.querySelector(".device-toggle")) return false;
    this._setDeviceMenu(true, "active");
    return true;
  }

  /** Close the player menu; false when it wasn't open. */
  closeOpen() {
    if (!this._deviceMenuOpen) return false;
    this._setDeviceMenu(false);
    return true;
  }

  _pickerOptions() {
    return [...(this.shadowRoot?.querySelectorAll(".device-menu-item") || [])];
  }

  _focusPicker(where, from = null) {
    if (where === "toggle") {
      this.shadowRoot?.querySelector(".device-toggle")?.focus();
      return;
    }
    const options = this._pickerOptions();
    if (options.length === 0) return;
    let i = 0;
    if (where === "last") i = options.length - 1;
    else if (where === "active") i = Math.max(0, options.findIndex((o) => o.getAttribute("aria-selected") === "true"));
    else if (where === "next" || where === "prev") {
      const at = options.indexOf(from);
      i = (at + (where === "next" ? 1 : -1) + options.length) % options.length;
    }
    options[i].focus();
  }

  /**
   * Keys on the picker stay in the picker: each key handled here is preventDefault()ed, which the
   * panel's global shortcuts (Space = play/pause, arrows = seek/volume) take as "already handled".
   * Space/Enter toggle the menu on the button and pick the focused player on an option; arrows,
   * Home and End move between players; Escape closes the menu and returns focus to the button.
   */
  _onPickerKeydown(e) {
    const target = e.target;
    const option = target?.closest?.(".device-menu-item") || null;
    if (!option && !target?.closest?.(".device-toggle")) return;
    switch (e.key) {
      case " ":
      case "Enter":
        e.preventDefault();
        if (option && !option.dataset.id) this._showAllPlayers();
        else if (option) this._selectDevice(option.dataset.id, true);
        else this._setDeviceMenu(!this._deviceMenuOpen, this._deviceMenuOpen ? null : "active");
        return;
      case "ArrowDown":
      case "ArrowUp":
        e.preventDefault();
        if (!this._deviceMenuOpen) this._setDeviceMenu(true, e.key === "ArrowDown" ? "active" : "last");
        else if (option) this._focusPicker(e.key === "ArrowDown" ? "next" : "prev", option);
        else this._focusPicker(e.key === "ArrowDown" ? "first" : "last");
        return;
      case "Home":
      case "End":
        if (!this._deviceMenuOpen) return;
        e.preventDefault();
        this._focusPicker(e.key === "Home" ? "first" : "last");
        return;
      case "Escape":
        if (!this._deviceMenuOpen) return;
        e.preventDefault();
        this._setDeviceMenu(false, "toggle");
        return;
      case "Tab":
        if (this._deviceMenuOpen) this._setDeviceMenu(false);
        return;
    }
  }

  _emitPlain(type) {
    this.dispatchEvent(new CustomEvent(type, { bubbles: true, composed: true }));
  }

  _showAllPlayers() {
    this._setDeviceMenu(false);
    this._emitPlain("volumio-all-players");
  }

  _selectDevice(key, refocus = false) {
    let configEntryId = key;
    if (this.allPlayers) {
      const { d } = this._menuRows().find((row) => row.key === key);
      if (d.disabled) return; // the menu stays: its line says why
      configEntryId = d.config_entry_id;
    }
    this._setDeviceMenu(false, refocus ? "toggle" : null);
    // Sent for the active device too: picking it is an explicit choice.
    this.dispatchEvent(new CustomEvent("volumio-device-change", {
      detail: { config_entry_id: configEntryId },
      bubbles: true,
      composed: true,
    }));
  }

  _renderBreadcrumb() {
    const segments = this.breadcrumb;
    const maxVisible = 5;
    const display = segments.length > maxVisible
      ? [segments[0], { label: "...", path: null }, ...segments.slice(-3)]
      : segments;

    return html`
      <div class="breadcrumb-row">
        ${display.map((seg, i) => {
          const isLast = i === display.length - 1;
          return html`
            ${i > 0 ? html`<span class="breadcrumb-sep"><litgui-icon icon="mdi:chevron-right" style="--mdc-icon-size:14px"></litgui-icon></span>` : ""}
            <span
              class="breadcrumb-segment ${isLast ? "current" : ""}"
              @click=${() => !isLast && seg.path != null && this._navigate(seg.path)}
            >${seg.label}</span>
          `;
        })}
      </div>
    `;
  }

  _navigate(view) {
    this.dispatchEvent(new CustomEvent("volumio-navigate", {
      detail: { view },
      bubbles: true,
      composed: true,
    }));
  }

  _toggleNav() {
    this.dispatchEvent(new CustomEvent("volumio-toggle-nav", {
      bubbles: true, composed: true,
    }));
  }

  _toggleQueue() {
    this.dispatchEvent(new CustomEvent("volumio-toggle-queue", {
      bubbles: true, composed: true,
    }));
  }

  _goBack() {
    this.dispatchEvent(new CustomEvent("volumio-back", {
      bubbles: true, composed: true,
    }));
  }

  _focusSearch() {
    const input = this.shadowRoot.querySelector(".search-field input");
    if (input) input.focus();
  }

  _onSearchFieldFocus() {
    this._searchFocused = true;
  }

  _onSearchFieldBlur() {
    // Delay to allow chip clicks to register
    setTimeout(() => { this._searchFocused = false; }, 200);
  }

  _onSearchInput(e) {
    this._searchValue = e.target.value;
    clearTimeout(this._debounceTimer);

    if (this._searchValue.trim().length < 2) {
      // Clear search results if query too short
      if (this._searchValue.trim().length === 0) {
        this.dispatchEvent(new CustomEvent("volumio-search-clear", {
          bubbles: true, composed: true,
        }));
      }
      return;
    }

    this._debounceTimer = setTimeout(() => {
      this._executeSearch(this._searchValue.trim());
    }, 300);
  }

  _onSearchKeydown(e) {
    if (e.key === "Escape") {
      this._clearSearch();
      e.target.blur();
    } else if (e.key === "Enter") {
      clearTimeout(this._debounceTimer);
      if (this._searchValue.trim().length >= 2) {
        this._executeSearch(this._searchValue.trim());
      }
    }
  }

  _executeSearch(query) {
    // Save to recent searches
    this._recentSearches = [query, ...this._recentSearches.filter(q => q !== query)].slice(0, 10);
    safeSet("volumio-recent-searches", JSON.stringify(this._recentSearches));

    this.dispatchEvent(new CustomEvent("volumio-search", {
      detail: { query },
      bubbles: true, composed: true,
    }));
  }

  _clearSearch() {
    this._searchValue = "";
    clearTimeout(this._debounceTimer);
    this.dispatchEvent(new CustomEvent("volumio-search-clear", {
      bubbles: true, composed: true,
    }));
  }

  _useRecentSearch(query) {
    this._searchValue = query;
    this._searchFocused = false;
    this._executeSearch(query);
  }

  _onSearchFocus() {
    this.dispatchEvent(new CustomEvent("volumio-search-focus", {
      bubbles: true, composed: true,
    }));
  }
}

customElements.define("volumio-top-bar", VolumioTopBar);
