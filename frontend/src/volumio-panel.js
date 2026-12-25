/**
 * Volumio Panel — main LitElement panel for Home Assistant sidebar.
 *
 * T17: Layout shell, player bar, Now Playing view.
 * Replaces T15 skeleton with production three-zone layout.
 *
 * Architecture:
 *   - This component owns hass, entity state, queue data, and routing
 *   - Sub-components receive data via properties, emit events upward
 *   - Service calls and WS subscriptions are centralized here
 */
import { LitElement, html, css } from "lit";
import { showPresses } from "./utils/press-feedback.js";
import { sharedStyles } from "./styles/shared-styles.js";
import { detectQuality } from "./utils/quality-utils.js";
import { formatClock, resolveArt, resolvePlayerArt } from "./utils/format-utils.js";
import { HISTORY_KEY, appHistoryKey, safeGet, safeSet, safeRemove } from "./utils/storage-utils.js";
import { createAdapter } from "./adapters/index.js";
import { AI_PARAM, aiCard, pairErrorMessage } from "./utils/cloud-labels.js";
import { COPY, siteOrigin } from "./utils/ai-flow.js";
import { attachPullToRefresh } from "./utils/pull-refresh.js";
import { APP_VERSION } from "./version.js";
import "./components/litgui-icon.js";
import "./components/top-bar.js";
import "./components/left-nav.js";
import "./components/player-bar.js";
import "./components/now-playing.js";
import "./components/browse-source-grid.js";
import "./components/browse-list.js";
import "./components/album-detail.js";
import "./components/artist-detail.js";
import "./components/search-results.js";
import "./components/breadcrumb-bar.js";
import "./components/context-menu.js";
import "./components/toast-notification.js";
import "./components/playlist-list.js";
import "./components/playlist-detail.js";
import "./components/favorites-view.js";
import "./components/history-view.js";
import "./components/settings-panel.js";
import "./components/ai-sheet.js";

// Map Volumio service names to display labels
const SERVICE_DISPLAY = {
  mpd: "Local",
  qobuz: "Qobuz",
  tidal: "TIDAL",
  spotify: "Spotify",
  spop: "Spotify",
  webradio: "Radio",
  pandora: "Pandora",
  youtube: "YouTube",
  youtube2: "YouTube",
  ytmusic: "YouTube Music",
};

// A list the player hasn't answered after this gets a note (_askList).
const LIST_SLOW_MS = 10000;

/** Adapters and the HA services: no answer came, the content says nothing. */
const isMissed = (result) => !result || !!(result.missed || result.response?.missed);

function serviceLabel(service) {
  if (!service) return "";
  return SERVICE_DISPLAY[service] || service.charAt(0).toUpperCase() + service.slice(1);
}

/** Corrupt-data resilient (issue #40). */
function readHistory(key) {
  try {
    const parsed = JSON.parse(safeGet(key, "[]"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** The player answered, but what was tapped didn't happen. */
function noEffectText(cmd) {
  if (cmd === "next" || cmd === "prev") return "The player didn't change songs.";
  if (cmd === "play") return "The player didn't start playing.";
  if (cmd === "pause") return "The player didn't pause.";
  return "The player didn't do that.";
}

class VolumioPanel extends LitElement {
  static get properties() {
    return {
      hass: { type: Object },
      narrow: { type: Boolean },
      route: { type: Object },
      panel: { type: Object },
      // Phone app (`app` attribute, P9-A): { litnet, playerId, cache, anchor }, set before connecting
      appPlayer: { attribute: false },
      _pull: { type: String, state: true },
      // Internal state
      _queue: { type: Array, state: true },
      _activeView: { type: String, state: true },
      _navMode: { type: String, state: true },
      _isMobile: { type: Boolean, state: true },
      _showQueue: { type: Boolean, state: true },
      _showNavFlyout: { type: Boolean, state: true },
      _isFavorite: { type: Boolean, state: true },
      // Browse state
      _browseStack: { type: Array, state: true },
      _browseItems: { type: Array, state: true },
      _browseLoading: { type: Boolean, state: true },
      _listNotes: { type: Object, state: true },
      _browseContext: { type: Object, state: true },
      _artistBio: { type: String, state: true },
      _similarArtists: { type: Array, state: true },
      _albumStory: { type: String, state: true },
      _albumCredits: { type: Array, state: true },
      _metadataLoading: { type: Object, state: true },
      // Search state
      _searchResults: { type: Object, state: true },
      _searchLoading: { type: Boolean, state: true },
      _searchQuery: { type: String, state: true },
      _searchTrail: { type: Array, state: true },
      // Real browse sources from Volumio
      _browseSources: { type: Array, state: true },
      _activeSourceUri: { type: String, state: true },
      // Multi-device (issue #38)
      _devices: { type: Array, state: true },
      _activeDeviceId: { type: String, state: true },
      // Context menu state
      _ctxOpen: { type: Boolean, state: true },
      _ctxX: { type: Number, state: true },
      _ctxY: { type: Number, state: true },
      _ctxItems: { type: Array, state: true },
      _ctxTarget: { type: Object, state: true },
      _ctxPlaylists: { type: Array, state: true },
      // Toast state
      _toastMessage: { type: String, state: true },
      _toastOpen: { type: Boolean, state: true },
      _toastUndo: { type: String, state: true },
      _toastUndoData: { type: Object, state: true },
      // T70-T: failed player taps so far (the player bar resyncs its volume thumb on a change)
      _tapFailures: { type: Number, state: true },
      // Queue panel state
      _queueConfirmClear: { type: Boolean, state: true },
      _aiOpen: { type: Boolean, state: true },
      _queueSaveOpen: { type: Boolean, state: true },
      _queueSaveName: { type: String, state: true },
      _dragIndex: { type: Number, state: true },
      _dragOverIndex: { type: Number, state: true },
      // Playlist state
      _playlistItems: { type: Array, state: true },
      _playlistDetailItems: { type: Array, state: true },
      _playlistDetailContext: { type: Object, state: true },
      _playlistLoading: { type: Boolean, state: true },
      // Favorites state
      _favoritesItems: { type: Array, state: true },
      _favoritesLoading: { type: Boolean, state: true },
      // History state
      _history: { type: Array, state: true },
      // Settings state
      _settingClickAction: { type: String, state: true },
      _settingQueueThumbnails: { type: Boolean, state: true },
      _settingBrowseViewMode: { type: String, state: true },
      // Cloud pairing state (standalone)
      _cloudStatus: { type: Object, state: true },
      _cloudPairPending: { type: Boolean, state: true },
      _cloudPairError: { type: String, state: true },
      // HA: every player's cloud status (undefined = not fetched yet, null = fetch failed)
      _haCloud: { type: Array, state: true },
    };
  }

  static get styles() {
    return [
      sharedStyles,
      css`
        :host {
          display: block;
          height: 100%;
          background: var(--primary-background-color, #121212);
          color: var(--primary-text-color, #e0e0e0);
          font-family: var(--ha-font-family, Roboto, sans-serif);
          box-sizing: border-box;
          overflow: hidden;
        }

        *,
        *::before,
        *::after {
          box-sizing: border-box;
        }

        .shell {
          display: grid;
          grid-template-rows: auto 1fr auto;
          height: 100%;
        }

        /* ── Three-zone content area ─────────────── */
        .content-area {
          display: grid;
          grid-template-columns: auto 1fr auto;
          overflow: hidden;
          position: relative;
        }

        .left-zone {
          overflow: hidden;
          transition: width 0.2s ease;
        }

        .left-zone.pinned {
          width: var(--volumio-nav-width-pinned, 240px);
        }

        .left-zone.collapsed {
          width: var(--volumio-nav-width-collapsed, 56px);
        }

        .left-zone.hidden {
          width: 0;
        }

        .center-zone {
          /* T70-S: always the 1fr column; with the left and right zones hidden (a landscape phone) it
             used to fall into the first, auto-sized column and shrink to its content. */
          grid-column: 2;
          overflow-y: auto;
          overflow-x: hidden;
          min-width: 0;
        }

        .right-zone {
          overflow: hidden;
          transition: width 0.2s ease;
        }

        .right-zone.pinned {
          width: var(--volumio-queue-width, 320px);
          border-left: 1px solid var(--divider-color, rgba(255,255,255,0.08));
          overflow-y: auto;
        }

        .right-zone.hidden {
          width: 0;
        }

        /* ── Flyout overlay ──────────────────────── */
        .flyout-scrim {
          position: fixed;
          inset: 0;
          background: rgba(0, 0, 0, 0.5);
          z-index: 190;
        }

        .flyout-panel {
          position: fixed;
          top: 0;
          bottom: 0;
          z-index: 200;
          transition: transform 0.2s ease-out;
        }

        .flyout-panel.left {
          left: 0;
          width: var(--volumio-nav-width-pinned, 240px);
        }

        .flyout-panel.right {
          right: 0;
          width: var(--volumio-queue-width, 320px);
        }

        /* ── Queue panel ─────────────────────────── */
        .queue-panel {
          display: flex;
          flex-direction: column;
          height: 100%;
        }

        .queue-header {
          display: flex;
          align-items: center;
          padding: 12px 16px;
          border-bottom: 1px solid var(--divider-color, rgba(255, 255, 255, 0.06));
          gap: 8px;
          flex-shrink: 0;
        }

        .queue-title {
          font-size: 16px;
          font-weight: 600;
          color: var(--primary-text-color);
        }

        .queue-count {
          font-size: 12px;
          color: var(--secondary-text-color);
          flex: 1;
        }

        .queue-clear-btn.queue-ai-btn {
          width: auto;
          border-radius: 16px;
          padding: 0 10px 0 8px;
          gap: 4px;
        }

        .queue-ai-btn span {
          font-size: 12px;
          font-weight: 600;
        }

        .queue-clear-btn {
          width: 32px;
          height: 32px;
          border-radius: 50%;
          border: none;
          background: transparent;
          color: var(--secondary-text-color);
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          padding: 0;
        }

        .queue-clear-btn:hover {
          background: var(--divider-color, rgba(255, 255, 255, 0.08));
          color: var(--primary-text-color);
        }

        .queue-clear-btn litgui-icon {
          --mdc-icon-size: 18px;
        }

        .queue-list {
          overflow-y: auto;
          flex: 1;
          outline: none;
        }

        .queue-empty {
          padding: 32px 16px;
          text-align: center;
          color: var(--secondary-text-color);
          font-size: 14px;
        }

        .queue-item {
          display: flex;
          align-items: center;
          padding: 6px 16px;
          gap: 10px;
          cursor: pointer;
          transition: background 0.1s;
        }

        .queue-item:hover {
          background: var(--divider-color, rgba(255, 255, 255, 0.06));
        }

        .queue-item.playing {
          border-left: 3px solid var(--primary-color, #03a9f4);
        }

        .queue-item.playing .qi-title {
          color: var(--primary-color, #03a9f4);
        }

        .qi-art {
          width: 40px;
          height: 40px;
          border-radius: 4px;
          overflow: hidden;
          flex-shrink: 0;
          background: var(--card-background-color, #2a2a2a);
          display: flex;
          align-items: center;
          justify-content: center;
        }

        .qi-art img {
          width: 100%;
          height: 100%;
          object-fit: cover;
        }

        .qi-art litgui-icon {
          --mdc-icon-size: 18px;
          color: var(--secondary-text-color);
          opacity: 0.4;
        }

        .qi-info {
          flex: 1;
          min-width: 0;
        }

        .qi-title {
          font-size: 13px;
          font-weight: 500;
          color: var(--primary-text-color);
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }

        .qi-artist {
          font-size: 12px;
          color: var(--secondary-text-color);
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }

        .qi-eq {
          --mdc-icon-size: 16px;
          color: var(--primary-color, #03a9f4);
          flex-shrink: 0;
        }

        /* ── Queue drag handle ───────────────────── */
        .qi-drag {
          width: 20px;
          display: flex;
          align-items: center;
          justify-content: center;
          cursor: grab;
          color: var(--secondary-text-color);
          opacity: 0;
          transition: opacity 0.1s;
          flex-shrink: 0;
          touch-action: none;
        }
        .qi-drag:active { cursor: grabbing; }
        .queue-item:hover .qi-drag { opacity: 0.6; }
        .qi-drag litgui-icon { --mdc-icon-size: 14px; }

        .queue-item.dragging {
          opacity: 0.4;
          background: var(--divider-color, rgba(255, 255, 255, 0.04));
        }

        .queue-item.drag-over-above {
          border-top: 2px solid var(--primary-color, #03a9f4);
        }
        .queue-item.drag-over-below {
          border-bottom: 2px solid var(--primary-color, #03a9f4);
        }

        /* ── Queue remove button ─────────────────── */
        .qi-remove {
          width: 24px;
          height: 24px;
          border-radius: 50%;
          border: none;
          background: transparent;
          color: var(--secondary-text-color);
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          padding: 0;
          opacity: 0;
          transition: opacity 0.1s, background 0.1s;
          flex-shrink: 0;
        }
        .queue-item:hover .qi-remove { opacity: 1; }
        .qi-remove:hover {
          background: var(--divider-color, rgba(255, 255, 255, 0.08));
          color: var(--error-color, #f44336);
        }
        .qi-remove litgui-icon { --mdc-icon-size: 14px; }

        /* ── Queue header actions ─────────────────── */
        .queue-actions {
          display: flex;
          align-items: center;
          gap: 4px;
        }

        /* ── Confirmation bar ─────────────────────── */
        .confirm-bar {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 8px 16px;
          background: var(--card-background-color, #2a2a2a);
          border-bottom: 1px solid var(--divider-color, rgba(255, 255, 255, 0.08));
          font-size: 13px;
          color: var(--primary-text-color);
        }
        .confirm-bar .confirm-btns {
          display: flex;
          gap: 8px;
        }
        .confirm-bar button {
          padding: 4px 12px;
          border-radius: 4px;
          border: none;
          font-size: 12px;
          cursor: pointer;
        }
        .confirm-bar .btn-yes {
          background: var(--error-color, #f44336);
          color: #fff;
        }
        .confirm-bar .btn-no {
          background: var(--divider-color, rgba(255, 255, 255, 0.12));
          color: var(--primary-text-color);
        }

        /* ── Save as playlist dialog ──────────────── */
        .save-dialog {
          display: flex;
          align-items: center;
          gap: 8px;
          padding: 8px 16px;
          border-bottom: 1px solid var(--divider-color, rgba(255, 255, 255, 0.08));
        }
        .save-dialog input {
          flex: 1;
          padding: 6px 10px;
          border-radius: 4px;
          border: 1px solid var(--divider-color, rgba(255, 255, 255, 0.12));
          background: transparent;
          color: var(--primary-text-color);
          font-size: 13px;
          outline: none;
        }
        .save-dialog input:focus {
          border-color: var(--primary-color, #03a9f4);
        }
        .save-dialog button {
          padding: 6px 12px;
          border-radius: 4px;
          border: none;
          font-size: 12px;
          cursor: pointer;
          background: var(--primary-color, #03a9f4);
          color: #fff;
        }

        /* ── Queue empty state ────────────────────── */
        .queue-empty-state {
          display: flex;
          flex-direction: column;
          align-items: center;
          justify-content: center;
          padding: 48px 16px;
          text-align: center;
          gap: 12px;
          color: var(--secondary-text-color);
          font-size: 13px;
        }
        .queue-empty-state litgui-icon {
          --mdc-icon-size: 32px;
          opacity: 0.3;
        }
        .queue-empty-state .browse-btn {
          padding: 6px 16px;
          border-radius: 16px;
          border: 1px solid var(--divider-color, rgba(255, 255, 255, 0.12));
          background: transparent;
          color: var(--primary-text-color);
          font-size: 12px;
          cursor: pointer;
          margin-top: 4px;
        }
        .queue-empty-state .browse-btn:hover {
          background: var(--divider-color, rgba(255, 255, 255, 0.08));
        }

        /* ── Active device offline (HA) ───────────── */
        /* ── Phone app: offline / pull-to-refresh bar ── */
        .app-bar {
          padding: 6px 16px;
          text-align: center;
          font-size: 13px;
          color: var(--secondary-text-color);
          background: var(--card-background-color, #1a1a1a);
          border-bottom: 1px solid var(--divider-color, rgba(255, 255, 255, 0.08));
        }
        .app-bar .relink {
          min-height: 40px;
          padding: 0 16px;
          font: inherit;
          font-weight: 600;
          color: var(--primary-color, #ef9f27);
          background: transparent;
          border: none;
          cursor: pointer;
        }

        .device-offline {
          display: flex;
          flex-direction: column;
          align-items: center;
          justify-content: center;
          min-height: 100%;
          box-sizing: border-box;
          padding: 48px;
          text-align: center;
          gap: 16px;
        }
        .device-offline litgui-icon {
          --mdc-icon-size: 48px;
          color: var(--secondary-text-color);
          opacity: 0.4;
        }
        .device-offline .message {
          font-size: 16px;
          color: var(--primary-text-color);
        }
        .device-offline .hint {
          font-size: 13px;
          color: var(--secondary-text-color);
        }
        .device-offline .browse-btn {
          padding: 10px 24px;
          border-radius: 20px;
          border: none;
          background: var(--primary-color, #03a9f4);
          color: #fff;
          font-size: 14px;
          font-weight: 500;
          cursor: pointer;
          transition: opacity 0.2s;
        }
        .device-offline .browse-btn:hover {
          opacity: 0.85;
        }

        /* ── Equalizer animation ──────────────────── */
        @keyframes eq-bar1 { 0%,100%{height:3px} 50%{height:12px} }
        @keyframes eq-bar2 { 0%,100%{height:8px} 50%{height:4px} }
        @keyframes eq-bar3 { 0%,100%{height:5px} 50%{height:11px} }
        .eq-bars {
          display: flex;
          align-items: flex-end;
          gap: 2px;
          height: 14px;
          flex-shrink: 0;
        }
        .eq-bars span {
          width: 3px;
          background: var(--primary-color, #03a9f4);
          border-radius: 1px;
        }
        .eq-bars span:nth-child(1) { animation: eq-bar1 0.8s ease-in-out infinite; }
        .eq-bars span:nth-child(2) { animation: eq-bar2 0.6s ease-in-out infinite 0.1s; }
        .eq-bars span:nth-child(3) { animation: eq-bar3 0.7s ease-in-out infinite 0.2s; }

        /* ── Placeholder views ───────────────────── */
        .placeholder-view {
          display: flex;
          flex-direction: column;
          align-items: center;
          justify-content: center;
          height: 100%;
          padding: var(--volumio-space-xxl, 48px);
          text-align: center;
          gap: var(--volumio-space-md, 16px);
        }

        .placeholder-view litgui-icon {
          --mdc-icon-size: 48px;
          color: var(--secondary-text-color);
          opacity: 0.3;
        }

        .placeholder-view .view-title {
          font-size: 22px;
          font-weight: 700;
          color: var(--primary-text-color);
        }

        .placeholder-view .view-desc {
          font-size: 14px;
          color: var(--secondary-text-color);
        }

        /* ── Mobile shell (T48 Phase 1) ──────────── */
        .shell-mobile {
          display: flex;
          flex-direction: column;
          height: 100%;
          overflow: hidden;
        }
        .shell-mobile .mobile-main {
          flex: 1;
          overflow-y: auto;
          overflow-x: hidden;
          min-height: 0;
        }
        .shell-mobile .flyout-panel.left {
          width: var(--volumio-nav-width-pinned, 240px);
        }
        .shell-mobile .flyout-panel.right {
          width: var(--volumio-mobile-drawer-width, min(320px, 86vw));
        }
        /* Left drawer: bound height only — volumio-left-nav scrolls internally via .nav-scroll */
        .shell-mobile .flyout-panel.left {
          height: 100dvh;
          max-height: 100dvh;
          overflow: hidden;
        }
        /* Right drawer (queue): no inner scroller, so the panel scrolls itself */
        .shell-mobile .flyout-panel.right {
          height: 100dvh;
          max-height: 100dvh;
          overflow-y: auto;
          overflow-x: hidden;
          -webkit-overflow-scrolling: touch;
          overscroll-behavior: contain;
          padding-bottom: env(safe-area-inset-bottom, 0px);
        }
        .shell-mobile .flyout-panel.left {
          padding-top: env(safe-area-inset-top, 0px);
        }
        .shell-mobile .flyout-panel.left,
        .shell-mobile .flyout-panel.right {
          background: var(--card-background-color, #1a1a1a);
        }

        .shell-mobile .mobile-row2 {
          display: flex;
          align-items: center;
          gap: 4px;
          min-height: 40px;
          padding: 0 4px;
          background: var(--card-background-color, #1a1a1a);
          border-bottom: 1px solid var(--divider-color, rgba(255, 255, 255, 0.08));
        }
        .shell-mobile .mobile-back {
          width: 40px;
          height: 40px;
          display: flex;
          align-items: center;
          justify-content: center;
          border: none;
          background: transparent;
          color: var(--primary-text-color);
          cursor: pointer;
          flex: 0 0 auto;
        }
        .shell-mobile .mobile-row2 volumio-breadcrumb-bar {
          flex: 1;
          min-width: 0;
        }
      `,
    ];
  }

  constructor() {
    super();
    // Mode detection: standalone host page sets the `standalone` attribute
    // on <volumio-panel>. HA panel registration sets no such attribute.
    // T57/T70: cloud mode — the cloud-host attribute carries the device
    // host ({uuid}.litgui.app / {uuid}.litgui.dev) the Worker-served shell
    // runs on. Validated HERE, not just by the host page: it must be an
    // anchored UUIDv4 device host AND the page's own host, so the panel can
    // only ever talk to its own origin (one bundle serves both envs).
    const cloudHost = (this.getAttribute("cloud-host") || "").toLowerCase();
    this._cloudHost =
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.litgui\.(app|dev)$/.test(cloudHost) &&
      cloudHost === window.location.host.toLowerCase()
        ? cloudHost
        : null;
    if (cloudHost && !this._cloudHost) {
      console.error("[volumio-panel] Invalid cloud-host attribute — panel inert:", cloudHost);
    }
    // P9-A: the phone app's shell (app-panel.js) sets the `app` attribute in its template.
    this._mode = this._cloudHost
      ? "cloud"
      : this.hasAttribute("app")
        ? "app"
        : this.hasAttribute("standalone")
          ? "volumio"
          : "ha";
    this._pull = "";
    this._detachPull = null;
    this._adapter = createAdapter(this._mode);
    this._adapterConnected = false;
    this._queue = [];
    this._activeView = "now-playing";
    this._navMode = "collapsed";
    this._isMobile = false;
    this._showQueue = false;
    this._showNavFlyout = false;
    this._isFavorite = false;
    this._favoritesCache = [];
    this._lastUri = null;
    this._keyHandler = this._onKeyDown.bind(this);
    // Browser-back interception (single armed sentinel)
    this._sentinelArmed = false;
    this._sentinelQueued = false;
    this._historySeeded = false;
    // Browse state
    this._browseStack = [];
    this._browseItems = [];
    this._browseLoading = false;
    this._browseContext = null; // metadata context for album/artist detail
    // Metadata state (artist bio, similar artists, album story, credits)
    this._artistBio = null;
    this._similarArtists = [];
    this._albumStory = null;
    this._albumCredits = [];
    this._metadataLoading = { bio: false, similar: false, story: false, credits: false };
    this._metadataArtistKey = null;
    this._metadataAlbumKey = null;
    // Search state
    this._searchResults = null;
    this._searchLoading = false;
    this._listAsks = {};   // list -> number of its newest request (_askList)
    this._playAsks = 0;    // see _playNow
    this._listNotes = {};  // list -> "working" / "missed"
    this._searchQuery = "";
    this._searchTrail = []; // [{title, uri}] — navigation chain from search
    this._browseSources = [];
    this._activeSourceUri = "";
    // Multi-device (issue #38)
    this._devices = [];
    this._activeDeviceId = "";
    // Context menu state
    this._ctxOpen = false;
    this._ctxX = 0;
    this._ctxY = 0;
    this._ctxItems = [];
    this._ctxTarget = null;
    this._ctxPlaylists = [];
    // Toast state
    this._toastMessage = "";
    this._toastOpen = false;
    this._toastUndo = null;
    this._toastUndoData = null;
    this._tapFailures = 0;
    // Queue panel state
    this._queueConfirmClear = false;
    this._aiOpen = false;
    this._aiWanted = this._mode === "cloud" && this._takeAiParam(); // opened for its AI sheet (cloud-labels.js aiCard)
    this._queueScroll = null; // {added, at, queue: the last _queue scrolled, focused} after an AI add
    this._queueSaveOpen = false;
    this._queueSaveName = "";
    this._dragIndex = -1;
    this._dragOverIndex = -1;
    // Playlist state
    this._playlistItems = [];
    this._playlistDetailItems = [];
    this._playlistDetailContext = null;
    this._playlistLoading = false;
    // Favorites state
    this._favoritesItems = [];
    this._favoritesLoading = false;
    this._historyKey = HISTORY_KEY;
    this._history = readHistory(this._historyKey);
    // Settings state
    this._settingClickAction = safeGet("volumio-default-click", "play_now");
    this._settingQueueThumbnails = safeGet("volumio-queue-thumbnails") !== "false";
    this._settingBrowseViewMode = safeGet("volumio-browse-view-mode", "grid");
    // Cloud pairing state (standalone; polled while settings view is active)
    this._cloudStatus = null;
    this._pairSubmittedAt = 0;
    this._cloudPairPending = false;
    this._cloudPairError = "";
    this._cloudPollTimer = null;
    this._haCloud = undefined;
    this._haCloudSeq = 0;
  }

  connectedCallback() {
    super.connectedCallback();
    this._applyBreakpoint();
    window.addEventListener("resize", this._onResize);
    // In the phone app the shell does it for every screen.
    if (this._mode === "volumio" || this._mode === "cloud") this._hidePresses = showPresses(this);
    window.addEventListener("keydown", this._keyHandler);
    window.addEventListener("popstate", this._onPopState);
    // Seed one sentinel so the very first browser-back press lands on the
    // popstate handler instead of leaving the page. Once per page load —
    // re-seeding on every reconnect would stack dead entries.
    if (!this._historySeeded) {
      this._historySeeded = true;
      this._pushHistorySentinel();
    }
    // Queue subscription via adapter (both modes)
    this._adapter.onQueueChange((queue) => {
      this._queue = (queue || []).filter(Boolean);
    });
    // Device list / active device updates (HA mode multi-device; the
    // volumio adapter never fires this — standalone leaves _devices = []
    // which keeps the top-bar device selector hidden).
    this._adapter.onDevicesChange(({ devices, activeId }) => {
      const previousId = this._activeDeviceId;
      const nextId = activeId || "";
      this._devices = devices;
      this._activeDeviceId = nextId;
      if (nextId && previousId && previousId !== nextId) {
        this._onActiveDeviceSwitched();
      } else if (nextId && !previousId && this._adapter.ready) {
        if (this._browseSources.length === 0) {
          this._fetchBrowseSources();
        }
      }
    });
    // State subscription — required for standalone (push-driven re-render
    // since there's no hass change to trip Lit's reactive cycle). Harmless
    // in HA mode: HAAdapter also fires onStateChange on diffs, and
    // requestUpdate is idempotent within a Lit batch.
    this._adapter.onStateChange(() => {
      this.requestUpdate();
    });
    // T70-W: volumio/cloud adapters mark the state stale after the page slept or the socket
    // dropped; now-playing and the player bar dim and freeze progress until fresh state arrives.
    // HAAdapter has no stale flag.
    this._adapter.onStaleChange?.(() => {
      this.requestUpdate();
    });
    // T70-T: volumio/cloud adapters send each player tap as one HTTPS request and report the ones
    // that did not succeed. The screen only ever shows pushed state; the toast is the tap's feedback.
    this._adapter.onTapFailed = ({ cmd, outcome }) => {
      this._showToast(outcome === "no_effect" ? noEffectText(cmd) : this._tapFailedText(outcome));
      this._tapFailures += 1;
    };
    // Round 2: a tap dropped before any request (replaced, queue full, waited too long): the
    // controls go back to the shown state, no toast. Round 3: only a dropped volume tap touches the
    // volume slider. T70-S: a seek's own outcome goes back to the seek bar that sent it (_onCommand).
    this._adapter.onTapDropped = ({ cmd }) => {
      if (cmd === "volume") this._tapFailures += 1;
    };
    // Standalone: connect immediately. HA mode connects in willUpdate
    // when hass arrives.
    // T57: cloud connects to the validated tunnel host — https/wss on
    // 443, no port suffix. else-if: the hostname:3000 standalone path
    // below must be unreachable in cloud mode (S2).
    if (this._mode === "cloud") {
      // T70: connection state for the shell (bubbling, composed): cloud-connected after every
      // handshake, cloud-connection-trouble on each failure while in trouble, litgui-unauthorized on a REST 401.
      const emit = (type, detail) =>
        this.dispatchEvent(new CustomEvent(type, { bubbles: true, composed: true, detail }));
      this._adapter.onConnected = () => emit("cloud-connected", {});
      this._adapter.onConnectionTrouble = (info) => emit("cloud-connection-trouble", info);
      this._adapter.onUnauthorized = () => emit("litgui-unauthorized", {});
      this._adapter
        .connect({ host: this._cloudHost })
        .catch((err) => {
          console.error("[volumio-panel] Cloud adapter connect failed:", err);
          // T57: surface the failure to the host page (the device-host
          // shell checks the session). Composed so it crosses the shadow root.
          this.dispatchEvent(
            new CustomEvent("cloud-connect-failed", {
              bubbles: true,
              composed: true,
              detail: { message: String(err && err.message ? err.message : err) },
            })
          );
        });
      this._adapterConnected = true;
    } else if (this._mode === "volumio") {
      this._adapter
        .connect({ host: window.location.hostname, port: 3000 })
        .catch((err) => {
          console.error("[volumio-panel] Adapter connect failed:", err);
        });
      this._adapterConnected = true;
    } else if (this._mode === "app") {
      this._connectApp();
    }
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this._adapter.disconnect();
    this._detachPull?.();
    if (this._cloudPollTimer !== null) {
      clearInterval(this._cloudPollTimer);
      this._cloudPollTimer = null;
    }
    this._hidePresses?.();
    window.removeEventListener("resize", this._onResize);
    window.removeEventListener("keydown", this._keyHandler);
    window.removeEventListener("popstate", this._onPopState);
  }

  _onResize = () => {
    this._applyBreakpoint();
  };

  _tapFailedText(outcome) {
    if (outcome === "unknown") return "Your player didn't answer. Check what's playing.";
    if (outcome === "plugin_outdated") {
      return this._mode === "app" ? "Update LitGUI on this player" : "Update the LitGUI plugin on your player";
    }
    // Phone app only.
    if (this._adapter.wrongPlayer) return "This isn't the player you opened. Reconnecting.";
    if (this._adapter.remoteProblem) return this._adapter.remoteProblem;
    return "Couldn't reach your player.";
  }

  // ── Phone app (P9-A) ──────────────────────────────────────

  _connectApp() {
    const { litnet, playerId, cache, anchor } = this.appPlayer;
    this._historyKey = appHistoryKey(playerId);
    this._history = readHistory(this._historyKey);
    this._adapter.onPlayerSelect = (id) =>
      this.dispatchEvent(new CustomEvent("litgui-app-player", { bubbles: true, composed: true, detail: { id } }));
    this._adapter.onOfflineAction = () => this._showToast("Player offline");
    this._adapter.onPageRefreshed = (page) => this._applyPage(page);
    // Every (re)connect: what is on screen may be the cached copy.
    this._adapter.onConnected = () => {
      this._reloadPage({ service: "get_browse_sources", data: {} });
      const shown = this._shownPage();
      if (shown && !this._adapter.wentUnanswered(shown)) this._reloadPage(shown);
    };
    this._detachPull = attachPullToRefresh(this, {
      scroller: () => this.shadowRoot?.querySelector(".mobile-main, .center-zone"),
      enabled: () => !this._adapter.offline && !!this._shownPage(),
      onChange: (phase) => { this._pull = phase; },
      refresh: () => this._reloadPage(this._shownPage(), true),
    });
    this._adapter.connect({ litnet, playerId, cache, anchor }).catch((err) => {
      console.error("[volumio-panel] App connect failed:", err);
    });
    this._adapterConnected = true;
  }

  /** The cacheable page now on screen, { service, data }, or null (now playing, settings, …). */
  _shownPage() {
    if (this._searchShown) return { service: "search", data: { query: this._searchQuery } };
    switch (this._activeView) {
      case "playlists":
        return { service: "browse", data: { uri: "playlists" } };
      case "playlist-detail":
        return this._playlistDetailContext?.uri
          ? { service: "browse", data: { uri: this._playlistDetailContext.uri } }
          : null;
      case "favorites":
        return { service: "favorites_list", data: {} };
      case "album-detail":
      case "artist-detail":
        return this._browseContext?.uri ? { service: "browse", data: { uri: this._browseContext.uri } } : null;
      case "browse": {
        const top = this._browseStack[this._browseStack.length - 1];
        return top ? { service: "browse", data: { uri: top.uri } } : { service: "get_browse_sources", data: {} };
      }
      default:
        return null;
    }
  }

  /** Read a page again and show it in place; `fresh` = from the player, not the cache. */
  async _reloadPage(page, fresh = false) {
    if (!page) return;
    const { service, data } = page;
    const result = await (fresh ? this._adapter.refreshPage(service, data) : this._adapter.call(service, data));
    if (!result.missed) this._applyPage({ service, data, response: result.response });
  }

  /** Show a page that arrived outside its view's own loader, if that page is still on screen. */
  _applyPage({ service, data, response }) {
    if (service === "get_browse_sources") {
      // The player's answer, also when it has none left (a missing answer never gets here).
      if (response.sources.length || this._browseSources.length) this._browseSources = response.sources;
      return;
    }
    if (service === "favorites_list") {
      const items = response.items || [];
      this._favoritesItems = items;
      this._favoritesCache = items;
      this._listNotes = { ...this._listNotes, favorites: "" };
      const uri = this._adapter.getState().uri;
      this._isFavorite = !!uri && items.some((it) => it?.uri === uri);
      return;
    }
    const shown = this._shownPage();
    if (shown?.service !== service || !response.navigation) return;
    if (service === "search" ? shown.data.query !== data.query : shown.data.uri !== data.uri) return;
    this._listNotes = { ...this._listNotes, [this._shownList]: "" };
    if (service === "search") {
      this._searchResults = response;
      return;
    }
    const items = (response.navigation.lists || []).flatMap((l) => l.items || []);
    if (this._activeView === "playlists") this._playlistItems = items;
    else if (this._activeView === "playlist-detail") this._playlistDetailItems = items;
    else if (this._activeView === "artist-detail") {
      this._browseItems = items.filter((it) => it.type !== "song" && it.type !== "track");
    } else this._browseItems = items;
  }

  /**
   * The phone's back button: close what is open, then the in-app back, then Now Playing.
   * false = nothing left to go back to in this panel.
   */
  handleBack() {
    // Menus the components keep themselves: the player picker, the mini player's popovers, the
    // full-size art.
    const children = this.shadowRoot?.querySelectorAll("volumio-top-bar, volumio-player-bar, volumio-now-playing") || [];
    if (this._ctxOpen) this._ctxOpen = false;
    else if ([...children].some((c) => c.closeOpen())) return true;
    else if (this._showNavFlyout) this._showNavFlyout = false;
    else if (this._aiOpen) this._aiOpen = false;
    else if (this._isMobile && this._showQueue) this._showQueue = false;
    else if (this._canGoBack) this._onBack();
    else if (this._activeView !== "now-playing") this._activeView = "now-playing";
    else return false;
    return true;
  }

  async _onAppClearCache() {
    await this._adapter.clearCache();
    this._showToast("Cache cleared");
  }

  /** Phone app: the offline notice and the pull-to-refresh hint above the content. */
  _renderAppBar() {
    if (this._adapter.offline) {
      const seen = this._adapter.lastSeen;
      return html`<div class="app-bar" role="status">Player offline${seen ? ` since ${formatClock(seen)}` : ""}${this._renderRemoteProblem()}</div>`;
    }
    if (!this._pull) return "";
    const text = { pull: "Pull to refresh", release: "Release to refresh", busy: "Refreshing…" }[this._pull];
    return html`<div class="app-bar" role="status">${text}</div>`;
  }

  /** Phone app: why the player can't be reached away from home either, and the way to link again. */
  _renderRemoteProblem() {
    const { remoteProblem, needsRelink } = this._adapter;
    if (!remoteProblem) return "";
    const relink = () => this.dispatchEvent(new CustomEvent("litgui-app-link", { bubbles: true, composed: true }));
    return html`<div>${remoteProblem}</div>${needsRelink ? html`<button class="relink" @click=${relink}>Re-link</button>` : ""}`;
  }

  /** What the players show next to a state that is not fresh. */
  get _staleText() {
    return this._adapter.offline ? "Offline" : "Updating…";
  }

  /** Album art goes through the HA proxy only in HA mode (the app's device ids are not HA's). */
  get _artEntryId() {
    return this._mode === "app" ? "" : this._activeDeviceId;
  }

  // ── Browser back interception ─────────────────────────────
  // Single-armed-sentinel scheme: at most ONE foreign entry lives in the
  // host app's history. While armed, the browser's back button pops it;
  // the popstate handler routes to _onBack and re-arms. In-app back and
  // search close disarm instead of popping — the stale entry stays in
  // history but its eventual pop is recognized (armed flag false) and
  // ignored. When _canGoBack is false the pop falls through unanswered
  // and the next press leaves the page normally. The in-app ← button
  // never touches history, so the two paths cannot double-fire.

  _onPopState = () => {
    // The pop itself consumed the top entry — armed or stale, it's gone.
    const wasArmed = this._sentinelArmed;
    this._sentinelArmed = false;
    if (wasArmed && this._canGoBack) {
      this._onBack();
      // Re-arm for the next press (_onBack just disarmed; push re-arms).
      this._pushHistorySentinel();
    }
  };

  _pushHistorySentinel() {
    // No-op while armed: one live sentinel, never a stack of them.
    if (this._sentinelArmed) return;
    // One entry per user action: a forward navigation can flow through
    // two push sites in the same tick (_onNavigate → _enterAlbumDetail).
    if (this._sentinelQueued) return;
    this._sentinelQueued = true;
    queueMicrotask(() => { this._sentinelQueued = false; });
    try {
      history.pushState({ litgui: true }, "");
      this._sentinelArmed = true;
    } catch (e) {
      // Embedded contexts (HA panel iframe) can refuse pushState; back
      // interception simply stays off.
    }
  }

  _applyBreakpoint() {
    this._isMobile = window.innerWidth <= 768;
    const w = window.innerWidth;
    if (w >= 1400) {
      this._navMode = "pinned";
      this._showQueue = true;
    } else if (w >= 1024) {
      this._navMode = "collapsed";
    } else {
      this._navMode = "hidden";
      this._showQueue = false;
    }
  }

  willUpdate(changedProps) {
    // HA mode only — standalone connects in connectedCallback and is
    // push-driven (no hass updates to relay).
    if (this._mode !== "ha") return;
    // Fire on either hass OR panel changes — Lit does not guarantee the
    // assignment order of reactive properties, so panel may arrive after
    // hass. Adapter must see late panel arrivals to resolve configEntryId.
    if (
      this.hass &&
      (changedProps.has("hass") || changedProps.has("panel"))
    ) {
      if (!this._adapterConnected) {
        this._adapter.connect({ hass: this.hass, panel: this.panel });
        this._adapterConnected = true;
      } else {
        this._adapter.updateHass(this.hass, this.panel);
      }
    }
  }

  updated(/* changedProps */) {
    // Cloud status polling tracks the active view — idempotent start/stop
    // on every render (same philosophy as the checks below), which catches
    // every mutation path of _activeView (nav, back button, popstate)
    // without changedProps bookkeeping. Deliberately ahead of the ready
    // gate: the poll is a plain same-origin fetch and must not depend on
    // the WebSocket adapter being connected.
    this._syncCloudPolling();
    this._scrollToAdded();
    this._openWantedAi();

    // Side effects gate on adapter readiness rather than hass/panel
    // changes. Works for both modes:
    //   - HA:          hass change → updateHass → ready → render → updated
    //   - Standalone:  pushState → onStateChange → requestUpdate → render → updated
    // The downstream checks (browse-sources empty, uri changed) are
    // already idempotent so running on every render is safe.
    if (!this._adapter.ready) return;

    if (this._browseSources.length === 0) {
      this._fetchBrowseSources();
    }

    const state = this._adapter.getState();
    const uri = state.uri || null;
    if (uri !== this._lastUri) {
      this._lastUri = uri;
      if (uri) {
        this._checkFavorite();
        // Phone app: the cached last state is not something played now.
        if (this._mode !== "app" || !this._adapter.stale) this._recordHistory(state);
      } else {
        this._isFavorite = false;
      }
    }
  }

  // ── Adapter Delegates ──────────────────────────────────────

  /** Call a volumio_ws service via adapter. Throws when a change wasn't sent to the player. */
  async _callService(service, data = {}, deviceId = undefined) {
    const result = await this._adapter.call(service, data, deviceId);
    if (result?.response?.success === false) throw new Error(`${service} not sent`);
    return result;
  }

  /**
   * Replace what plays. Resolves whether it was sent. A song not sent because a newer one was chosen
   * meanwhile is no failure to tell the user.
   */
  async _playNow(service, data) {
    const ask = (this._playAsks += 1);
    try {
      await this._callService(service, data);
      this._refreshQueue();
      return true;
    } catch (err) {
      console.error(`[volumio-panel] ${service} failed:`, err);
      if (ask === this._playAsks) this._showFailure(err, "Failed to play");
      return false;
    }
  }

  /**
   * Ask for what `list` shows ("browse", "search", "playlists", "playlist", "favorites"). Null when it
   * was asked for something else meanwhile: a late answer then belongs nowhere. While the player takes
   * long, and when it never answers, _renderCenterContent says so instead of showing an empty list.
   */
  async _askList(list, service, data = {}) {
    const asks = this._listAsks;
    const ask = (asks[list] = (asks[list] || 0) + 1);
    const current = () => this._listAsks === asks && asks[list] === ask;
    const note = (text) => { if (current()) this._listNotes = { ...this._listNotes, [list]: text }; };
    note("");
    const slow = setTimeout(() => note("working"), LIST_SLOW_MS);
    try {
      const result = await this._callService(service, data);
      note(isMissed(result) ? "missed" : "");
      return current() ? result : null;
    } catch (err) {
      note("missed");
      if (!current()) return null;
      throw err;
    } finally {
      clearTimeout(slow);
    }
  }

  /** What `list` shows now is something else: the answer to an open request for it belongs nowhere. */
  _dropList(list) {
    this._listAsks[list] = (this._listAsks[list] || 0) + 1;
    this._listNotes = { ...this._listNotes, [list]: "" };
  }

  /** The list on screen (as _askList names it), or undefined. */
  get _shownList() {
    if (this._searchShown) return "search";
    const view = this._activeView;
    if (view === "album-detail" || view === "artist-detail" || (view === "browse" && this._browseStack.length > 0)) return "browse";
    return { playlists: "playlists", "playlist-detail": "playlist", favorites: "favorites" }[view];
  }

  /** The note for the list on screen, or "". */
  _shownListNote() {
    return this._listNotes[this._shownList] || "";
  }

  _getQualityInfo() {
    const state = this._adapter.getState();
    if (state.state === "unavailable") return null;

    const inputs = {
      trackType: state.trackType,
      samplerate: state.samplerate,
      bitdepth: state.bitdepth,
      bitrate: state.bitrate,
      isStream: state._raw?.media_content_type === "channel",
    };

    return detectQuality(inputs);
  }

  // ── Render ────────────────────────────────────────────────

  render() {
    return this._isMobile ? this._renderMobileLayout() : this._renderDesktopLayout();
  }

  _renderDesktopLayout() {
    const s = this._adapter.getState();
    const qualityInfo = this._getQualityInfo();
    const artUrl = resolvePlayerArt(s, this._artEntryId);

    const navSources = this._getNavSources();

    return html`
      <div class="shell"
        @volumio-context-menu=${this._onContextMenuRequest}
        @volumio-playlist-select=${this._onPlaylistSelect}
        @volumio-playlist-create=${this._onPlaylistCreate}
        @volumio-playlist-play=${this._onPlaylistPlay}
        @volumio-playlist-enqueue=${this._onPlaylistEnqueue}
        @volumio-playlist-delete=${this._onPlaylistDelete}
        @volumio-playlist-remove-track=${this._onPlaylistRemoveTrack}
        @volumio-history-clear=${this._onHistoryClear}
        @volumio-setting-change=${this._onSettingChange}
        @volumio-set-ui=${this._onSetUi}
        @volumio-cloud-pair=${this._onCloudPair}
        @litgui-app-clear-cache=${this._onAppClearCache}
      >
        <volumio-top-bar
          active-view="${this._activeView}"
          .breadcrumb=${[]}
          ?narrow=${this.narrow}
          ?show-back-button=${this._browseStack.length > 0 || this._activeView === "album-detail" || this._activeView === "artist-detail" || this._activeView === "playlist-detail" || !!this._searchQuery}
          .devices=${this._devices}
          active-device-id="${this._activeDeviceId}"
          @volumio-navigate=${this._onNavigate}
          @volumio-toggle-nav=${this._onToggleNav}
          @volumio-toggle-queue=${this._onToggleQueue}
          @volumio-back=${this._onBack}
          @volumio-search=${this._onSearch}
          @volumio-search-clear=${this._onSearchClear}
          @volumio-device-change=${this._onDeviceChange}
          ?all-players=${this._mode === "app"}
          @volumio-device-menu=${() => this._adapter.refreshDevices()}
          @volumio-all-players=${this._onAllPlayers}
        ></volumio-top-bar>
        ${this._renderAppBar()}

        <div class="content-area">
          ${this._renderLeftZone(navSources)}

          <div class="center-zone">
            ${this._searchTrail.length > 0 && (this._activeView === "album-detail" || this._activeView === "artist-detail")
              ? html`
                  <volumio-breadcrumb-bar
                    .trail=${this._searchTrail}
                    @volumio-breadcrumb-click=${this._onSearchBreadcrumbClick}
                  ></volumio-breadcrumb-bar>
                `
              : (this._browseStack.length > 0 &&
                 (this._activeView === "browse" ||
                  this._activeView === "album-detail" ||
                  this._activeView === "artist-detail"))
                ? html`
                    <volumio-breadcrumb-bar
                      .trail=${this._browseStack}
                      @volumio-breadcrumb-click=${this._onBreadcrumbClick}
                    ></volumio-breadcrumb-bar>
                  `
                : ""}
            ${this._renderCenterContent(s, qualityInfo, artUrl)}
          </div>

          ${this._renderRightZone()}
        </div>

        <volumio-player-bar
          player-state="${s.state}"
          wanted-state="${this._adapter.wantedState || ""}"
          skipping="${this._adapter.skipping || ""}"
          ?stale=${!!this._adapter.stale}
          stale-text="${this._staleText}"
          title="${s.title}"
          artist="${s.artist}"
          album-art="${artUrl}"
          .duration=${s.duration}
          .position=${s.position}
          position-updated-at="${s.positionUpdatedAt}"
          .volume=${s.volume}
          ?muted=${s.muted}
          ?shuffle=${s.shuffle}
          repeat="${s.repeat}"
          .quality=${qualityInfo}
          source="${s.source}"
          .volumeEnabled=${s.volumeEnabled}
          .isFavorite=${this._isFavorite}
          .tapFailures=${this._tapFailures}
          track-key="${this._trackKey(s)}"
          @volumio-command=${this._onCommand}
          @volumio-navigate=${this._onNavigate}
          @volumio-toggle-favorite=${this._onToggleFavorite}
        ></volumio-player-bar>
      </div>

      ${this._showNavFlyout ? html`
        <div class="flyout-scrim" @click=${() => this._showNavFlyout = false}></div>
        <div class="flyout-panel left">
          <volumio-left-nav
            .sources=${navSources}
            mode="flyout"
            .standalone=${this._mode === "volumio" || this._mode === "app"}
            active-view="${this._activeView}"
            active-source="${this._activeSourceUri}"
            @volumio-navigate=${this._onNavigate}
            @volumio-nav-pin=${this._onNavPin}
          ></volumio-left-nav>
        </div>
      ` : ""}

      <volumio-context-menu
        ?open=${this._ctxOpen}
        .x=${this._ctxX}
        .y=${this._ctxY}
        .items=${this._ctxItems}
        .submenuItems=${this._ctxPlaylists}
        @volumio-context-action=${this._onContextAction}
        @volumio-context-close=${() => { this._ctxOpen = false; }}
      ></volumio-context-menu>

      ${this._renderAiSheet()}

      <volumio-toast-notification
        ?open=${this._toastOpen}
        message="${this._toastMessage}"
        undo-action="${this._toastUndo || ""}"
        @volumio-toast-undo=${this._onToastUndo}
        @volumio-toast-dismiss=${() => { this._toastOpen = false; }}
      ></volumio-toast-notification>
    `;
  }

  // True in exactly the cases where _onBack does something other than land
  // on now-playing. Mirrors the branch structure of _onBack so the mobile
  // back button only appears when it would actually move you.
  get _canGoBack() {
    if (this._searchTrail.length > 0 &&
        (this._activeView === "album-detail" || this._activeView === "artist-detail")) return true;
    if (this._searchQuery) return true;
    if (this._activeView === "playlist-detail") return true;
    if (this._activeView === "album-detail" || this._activeView === "artist-detail") return true;
    if (this._browseStack.length >= 1) return true;
    return false;
  }

  /**
   * T70-S: identity of the shown track on the active device (HA: a device switch is a change even
   * with the same uri and queue index); the seek bar cancels a gesture when it changes.
   */
  _trackKey(s) {
    return `${this._activeDeviceId}|${s.uri ?? ""}|${s.queuePosition ?? ""}`;
  }

  // Mirrors the breadcrumb ternary's condition so visibility and the
  // rendered trail never disagree.
  get _mobileHasBreadcrumb() {
    const t = (this._searchTrail.length > 0 &&
               (this._activeView === "album-detail" || this._activeView === "artist-detail"));
    const b = (this._browseStack.length > 0 &&
               (this._activeView === "browse" || this._activeView === "album-detail" || this._activeView === "artist-detail"));
    return t || b;
  }

  _renderMobileLayout() {
    const s = this._adapter.getState();
    const qualityInfo = this._getQualityInfo();
    const artUrl = resolvePlayerArt(s, this._artEntryId);

    const navSources = this._getNavSources();

    return html`
      <div class="shell-mobile"
        @volumio-context-menu=${this._onContextMenuRequest}
        @volumio-playlist-select=${this._onPlaylistSelect}
        @volumio-playlist-create=${this._onPlaylistCreate}
        @volumio-playlist-play=${this._onPlaylistPlay}
        @volumio-playlist-enqueue=${this._onPlaylistEnqueue}
        @volumio-playlist-delete=${this._onPlaylistDelete}
        @volumio-playlist-remove-track=${this._onPlaylistRemoveTrack}
        @volumio-history-clear=${this._onHistoryClear}
        @volumio-setting-change=${this._onSettingChange}
        @volumio-set-ui=${this._onSetUi}
        @volumio-cloud-pair=${this._onCloudPair}
        @litgui-app-clear-cache=${this._onAppClearCache}
      >
        <volumio-top-bar
          ?mobile=${true}
          active-view="${this._activeView}"
          .breadcrumb=${[]}
          ?narrow=${this.narrow}
          ?show-back-button=${this._browseStack.length > 0 || this._activeView === "album-detail" || this._activeView === "artist-detail" || this._activeView === "playlist-detail" || !!this._searchQuery}
          .devices=${this._devices}
          active-device-id="${this._activeDeviceId}"
          @volumio-navigate=${this._onNavigate}
          @volumio-toggle-nav=${this._onToggleNav}
          @volumio-toggle-queue=${this._onToggleQueue}
          @volumio-back=${this._onBack}
          @volumio-search=${this._onSearch}
          @volumio-search-clear=${this._onSearchClear}
          @volumio-device-change=${this._onDeviceChange}
          ?all-players=${this._mode === "app"}
          @volumio-device-menu=${() => this._adapter.refreshDevices()}
          @volumio-all-players=${this._onAllPlayers}
        ></volumio-top-bar>
        ${this._renderAppBar()}

        ${(this._canGoBack || this._mobileHasBreadcrumb) ? html`
          <div class="mobile-row2">
            ${this._canGoBack ? html`
              <button class="mobile-back" @click=${this._onBack} aria-label="Back">
                <litgui-icon icon="mdi:arrow-left"></litgui-icon>
              </button>
            ` : ""}
            ${this._mobileHasBreadcrumb ? html`
              ${this._searchTrail.length > 0 && (this._activeView === "album-detail" || this._activeView === "artist-detail")
                ? html`
                    <volumio-breadcrumb-bar
                      .trail=${this._searchTrail}
                      @volumio-breadcrumb-click=${this._onSearchBreadcrumbClick}
                    ></volumio-breadcrumb-bar>
                  `
                : (this._browseStack.length > 0 &&
                   (this._activeView === "browse" ||
                    this._activeView === "album-detail" ||
                    this._activeView === "artist-detail"))
                  ? html`
                      <volumio-breadcrumb-bar
                        .trail=${this._browseStack}
                        @volumio-breadcrumb-click=${this._onBreadcrumbClick}
                      ></volumio-breadcrumb-bar>
                    `
                  : ""}
            ` : ""}
          </div>
        ` : ""}

        <div class="mobile-main">
          ${this._renderCenterContent(s, qualityInfo, artUrl)}
        </div>

        <volumio-player-bar
          mini
          player-state="${s.state}"
          wanted-state="${this._adapter.wantedState || ""}"
          skipping="${this._adapter.skipping || ""}"
          ?stale=${!!this._adapter.stale}
          stale-text="${this._staleText}"
          .tapFailures=${this._tapFailures}
          title="${s.title}"
          artist="${s.artist}"
          album-art="${artUrl}"
          .duration=${s.duration}
          .position=${s.position}
          position-updated-at="${s.positionUpdatedAt}"
          .volume=${s.volume}
          ?muted=${s.muted}
          ?shuffle=${s.shuffle}
          repeat="${s.repeat}"
          .quality=${qualityInfo}
          source="${s.source}"
          .volumeEnabled=${s.volumeEnabled}
          .isFavorite=${this._isFavorite}
          @volumio-command=${this._onCommand}
          @volumio-navigate=${this._onNavigate}
          @volumio-toggle-favorite=${this._onToggleFavorite}
        ></volumio-player-bar>

        ${this._showNavFlyout ? html`
          <div class="flyout-scrim" @click=${() => this._showNavFlyout = false}></div>
          <div class="flyout-panel left">
            <volumio-left-nav
              .sources=${navSources}
              mode="flyout"
              .standalone=${this._mode === "volumio" || this._mode === "app"}
              active-view="${this._activeView}"
              active-source="${this._activeSourceUri}"
              @volumio-navigate=${this._onNavigate}
              @volumio-nav-pin=${this._onNavPin}
            ></volumio-left-nav>
          </div>
        ` : ""}

        ${this._showQueue ? html`
          <div class="flyout-scrim" @click=${() => this._showQueue = false}></div>
          <div class="flyout-panel right">${this._renderQueuePanel()}</div>
        ` : ""}

        <volumio-context-menu
          ?open=${this._ctxOpen}
          .x=${this._ctxX}
          .y=${this._ctxY}
          .items=${this._ctxItems}
          .submenuItems=${this._ctxPlaylists}
          @volumio-context-action=${this._onContextAction}
          @volumio-context-close=${() => { this._ctxOpen = false; }}
        ></volumio-context-menu>

        ${this._renderAiSheet()}

        <volumio-toast-notification
          ?open=${this._toastOpen}
          message="${this._toastMessage}"
          undo-action="${this._toastUndo || ""}"
          @volumio-toast-undo=${this._onToastUndo}
          @volumio-toast-dismiss=${() => { this._toastOpen = false; }}
        ></volumio-toast-notification>
      </div>
    `;
  }

  _renderLeftZone(sources) {
    if (this._navMode === "hidden") return html``;

    return html`
      <div class="left-zone ${this._navMode}">
        <volumio-left-nav
          .sources=${sources}
          mode="${this._navMode}"
          .standalone=${this._mode === "volumio" || this._mode === "app"}
          active-view="${this._activeView}"
          active-source="${this._activeSourceUri}"
          @volumio-navigate=${this._onNavigate}
          @volumio-nav-pin=${this._onNavPin}
        ></volumio-left-nav>
      </div>
    `;
  }

  _renderRightZone() {
    if (!this._showQueue) return html``;
    return html`<div class="right-zone pinned">${this._renderQueuePanel()}</div>`;
  }

  /**
   * T73 P1: the AI sheet. Cloud and phone app: the full sheet over /__litgui/ai. LAN / HA: the way to it.
   */
  _renderAiSheet() {
    const s = this._adapter.getState();
    return html`
      <litgui-ai-sheet
        ?open=${this._aiOpen}
        mode=${this._mode}
        .adapter=${this._adapter}
        .track=${{ title: s.title, artist: s.artist, uri: s.uri, position: s.queuePosition }}
        .card=${this._aiCard()}
        .needsLink=${this._adapter.aiNeedsLink || null}
        @litgui-ai-close=${() => { this._aiOpen = false; }}
        @litgui-ai-placed=${this._onAiPlaced}
        @litgui-ai-missed=${(e) => this._showToast(e.detail.message)}
      ></litgui-ai-sheet>
    `;
  }

  /**
   * An Add pressed in this page's AI sheet put its songs in the queue: show them. A sheet the user
   * closed while the add ran doesn't open the queue over what they went on to; the toast says it.
   */
  _onAiPlaced(e) {
    const { added, count, at } = e.detail;
    this._showToast(!added
      ? COPY.alreadyQueued
      : added < count
      ? `Added ${added} of ${count} songs to the queue`
      : `Added ${added} song${added === 1 ? "" : "s"} to the queue`);
    if (!this._aiOpen) return;
    this._aiOpen = false;
    this._showQueue = true;
    // The plugin says where the first new song is (an older one doesn't: then they are the last ones).
    // The pushed queue can arrive after the answer, and Clear and add pushes twice: until this expires every queue that comes in is scrolled once.
    const scroll = { added, at, queue: null, focused: false };
    this._queueScroll = scroll;
    setTimeout(() => { if (this._queueScroll === scroll) this._queueScroll = null; }, 3000);
  }

  _scrollToAdded() {
    const scroll = this._queueScroll;
    if (!scroll || scroll.queue === this._queue || !this._showQueue) return;
    const list = this.renderRoot.querySelector(".queue-list");
    if (list && !scroll.focused) {
      // the button that had the focus went with the sheet
      list.focus({ preventScroll: true });
      scroll.focused = true;
    }
    const row = list?.querySelectorAll(".queue-item")[scroll.at ?? Math.max(0, this._queue.length - scroll.added)];
    if (!row) return;
    scroll.queue = this._queue;
    list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top;
  }

  _onAiOpen() {
    // a phone shows one of them at a time; beside the player the queue stays
    if (this._isMobile) this._showQueue = false;
    this._aiOpen = true;
    if (this._mode === "volumio") this._fetchCloudStatus();
    else if (this._haCloudAllowed()) this._fetchHaCloud();
  }

  /** Was this page opened for AI playlists? The address is cleaned: a reload doesn't open them again. */
  _takeAiParam() {
    const url = new URL(window.location.href);
    if (url.searchParams.get(AI_PARAM) !== "1") return false;
    url.searchParams.delete(AI_PARAM);
    history.replaceState(history.state, "", url.pathname + url.search);
    return true;
  }

  /** Once the song shown is known: the sheet offers it as a starting track. */
  _openWantedAi() {
    if (!this._aiWanted || !this._adapter.ready) return;
    this._aiWanted = false;
    this._onAiOpen();
  }

  /** LAN and HA: what the AI sheet says and links to for the player shown. */
  _aiCard() {
    if (this._mode === "volumio") return aiCard(this._cloudStatus || undefined); // null until the first answer
    if (this._mode !== "ha") return null;
    if (!this._haCloudAllowed()) return { text: "AI playlists open in the LitGUI cloud player. A Home Assistant administrator can open it from here." };
    const { result, name = "" } = this._haCloudPlayers().find((p) => p.id === this._activeDeviceId) || {};
    return aiCard(result && (result.status || null), name);
  }

  _renderQueuePanel() {
    const loading = this._queue.length === 0 && this._adapter.queueKnown === false;
    const s = this._adapter.getState();
    const currentPosition = s.queuePosition;
    const volumioUrl = this._adapter.getVolumioUrl();

    return html`
      <div class="queue-panel">
        <div class="queue-header">
          <span class="queue-title">Queue</span>
          <span class="queue-count">${loading || this._adapter.queueTooLarge ? "" : `${this._queue.length} track${this._queue.length !== 1 ? "s" : ""}`}</span>
          <div class="queue-actions">
            <button class="queue-clear-btn queue-ai-btn" @click=${this._onAiOpen} title="AI playlists">
              <litgui-icon icon="mdi:creation"></litgui-icon><span>AI</span>
            </button>
            <button class="queue-clear-btn" @click=${this._onQueueSaveStart} title="Save as playlist">
              <litgui-icon icon="mdi:content-save-outline"></litgui-icon>
            </button>
            <button class="queue-clear-btn" @click=${this._onQueueClearClick} title="Clear queue">
              <litgui-icon icon="mdi:delete-outline"></litgui-icon>
            </button>
          </div>
        </div>
        ${this._queueConfirmClear ? html`
          <div class="confirm-bar">
            <span>Clear queue?</span>
            <div class="confirm-btns">
              <button class="btn-yes" @click=${this._onQueueClear}>Yes</button>
              <button class="btn-no" @click=${() => { this._queueConfirmClear = false; }}>No</button>
            </div>
          </div>
        ` : ""}
        ${this._queueSaveOpen ? html`
          <div class="save-dialog">
            <input
              type="text"
              placeholder="Playlist name"
              .value=${this._queueSaveName}
              @input=${(e) => { this._queueSaveName = e.target.value; }}
              @keydown=${(e) => { if (e.key === "Enter") this._onQueueSaveConfirm(); if (e.key === "Escape") this._queueSaveOpen = false; }}
            />
            <button @click=${this._onQueueSaveConfirm}>Save</button>
          </div>
        ` : ""}
        <div class="queue-list" tabindex="-1" role="region" aria-label="Queue">
          ${this._adapter.queueTooLarge
            ? html`<div class="queue-empty-state" role="status">Queue too large to show</div>`
            : loading
            ? html`<div class="queue-empty-state" role="status">Loading queue…</div>`
            : this._queue.length === 0
            ? html`
              <div class="queue-empty-state">
                <litgui-icon icon="mdi:playlist-music-outline"></litgui-icon>
                <div>Queue is empty</div>
                <div>Browse for music to start playing.</div>
                <button class="browse-btn" @click=${() => this._onNavigate({ detail: { view: "browse" } })}>Browse</button>
              </div>`
            : this._queue.map((item, i) => {
              if (!item) return "";
              return html`
              <div
                class="queue-item ${i === currentPosition ? "playing" : ""} ${i === this._dragIndex ? "dragging" : ""} ${i === this._dragOverIndex ? (this._dragIndex < i ? "drag-over-below" : "drag-over-above") : ""}"
                @click=${() => this._onQueueItemClick(i)}
                @contextmenu=${(e) => this._onQueueContextMenu(e, item, i)}
              >
                <div class="qi-drag"
                  @pointerdown=${(e) => this._onDragStart(e, i)}
                >
                  <litgui-icon icon="mdi:drag-horizontal-variant"></litgui-icon>
                </div>
                ${this._settingQueueThumbnails ? html`
                  <div class="qi-art">
                    ${item.albumart
                      ? html`<img src="${resolveArt(item.albumart, volumioUrl, this._artEntryId)}" alt="" loading="lazy" />`
                      : html`<litgui-icon icon="mdi:music-note"></litgui-icon>`}
                  </div>
                ` : ""}
                <div class="qi-info">
                  <div class="qi-title">${item.name || item.title || "—"}</div>
                  <div class="qi-artist">${item.artist || ""}</div>
                </div>
                ${i === currentPosition
                  ? html`<div class="eq-bars"><span></span><span></span><span></span></div>`
                  : ""}
                <button class="qi-remove" @click=${(e) => this._onQueueRemove(e, i)} title="Remove">
                  <litgui-icon icon="mdi:close"></litgui-icon>
                </button>
              </div>
            `;
            })}
        </div>
      </div>
    `;
  }

  /** Search results cover every view but the details opened from them. */
  get _searchShown() {
    return !!this._searchQuery && this._activeView !== "album-detail" && this._activeView !== "artist-detail";
  }

  _renderCenterContent(s, qualityInfo, artUrl) {
    const volumioUrl = this._adapter.getVolumioUrl();
    const note = this._shownListNote();
    if (note === "working") {
      return this._renderPlaceholder("Still working…", "mdi:magnify", "Your player is taking its time. The answer appears here as soon as it arrives.");
    }
    if (note === "missed") {
      return this._renderPlaceholder("No answer", "mdi:help-circle", "Your player didn't answer. Please try again.");
    }
    if (this._searchShown) {
      return this._renderSearchView(s, volumioUrl);
    }

    switch (this._activeView) {
      case "now-playing":
        if (this._isActiveDeviceOffline(s)) return this._renderDeviceOffline();
        return html`
          <volumio-now-playing
            player-state="${s.state}"
            ?stale=${!!this._adapter.stale}
            stale-text="${this._staleText}"
            title="${s.title}"
            artist="${s.artist}"
            album="${s.album}"
            album-art="${artUrl}"
            .quality=${qualityInfo}
            source="${s.source}"
            .isFavorite=${this._isFavorite}
            .duration=${s.duration}
            .position=${s.position}
            position-updated-at="${s.positionUpdatedAt}"
            track-key="${this._trackKey(s)}"
            @volumio-command=${this._onCommand}
            @volumio-navigate=${this._onNavigate}
            @volumio-toggle-favorite=${this._onToggleFavorite}
          ></volumio-now-playing>
        `;
      case "browse":
        return this._renderBrowseView(s, volumioUrl);
      case "album-detail":
        return this._renderAlbumDetail(s, volumioUrl);
      case "artist-detail":
        return this._renderArtistDetail(volumioUrl);
      case "playlists":
        return this._renderPlaylistList();
      case "playlist-detail":
        return this._renderPlaylistDetail();
      case "favorites":
        return this._renderFavorites();
      case "history":
        return this._renderHistory();
      case "settings":
        return this._renderSettings();
      default:
        return this._renderPlaceholder("", "mdi:help-circle", `Unknown view: ${this._activeView}`);
    }
  }

  _renderBrowseView(s, volumioUrl) {
    // If no browse stack, show source grid
    if (this._browseStack.length === 0) {
      return html`
        <volumio-browse-source-grid
          .sources=${this._browseSources}
          volumio-url="${volumioUrl}"
          config-entry-id="${this._artEntryId}"
          @volumio-source-select=${this._onSourceSelect}
        ></volumio-browse-source-grid>
      `;
    }

    // Show browse list for current level
    return html`
      <volumio-browse-list
        .items=${this._browseItems}
        ?loading=${this._browseLoading}
        current-uri="${s.uri}"
        volumio-url="${volumioUrl}"
        config-entry-id="${this._artEntryId}"
        @volumio-item-click=${this._onBrowseItemClick}
        @volumio-item-play=${this._onBrowseItemPlay}
      ></volumio-browse-list>
    `;
  }

  _renderAlbumDetail(s, volumioUrl) {
    const ctx = this._browseContext || {};
    return html`
      <volumio-album-detail
        album-title="${ctx.title || ""}"
        album-artist="${ctx.artist || ""}"
        album-art="${ctx.albumart || ""}"
        album-uri="${ctx.uri || ""}"
        album-service="${ctx.service || ""}"
        .tracks=${this._browseItems}
        ?loading=${this._browseLoading}
        current-uri="${s.uri}"
        volumio-url="${volumioUrl}"
        config-entry-id="${this._artEntryId}"
        .story=${this._albumStory}
        .credits=${this._albumCredits}
        ?story-loading=${this._metadataLoading.story}
        ?credits-loading=${this._metadataLoading.credits}
        @volumio-track-click=${this._onTrackPlay}
        @volumio-album-play=${this._onAlbumPlay}
        @volumio-album-add-queue=${this._onAlbumAddQueue}
        @volumio-navigate=${this._onNavigate}
        @volumio-similar-artist-click=${this._onSimilarArtistClick}
      ></volumio-album-detail>
    `;
  }

  _renderArtistDetail(volumioUrl) {
    const ctx = this._browseContext || {};
    return html`
      <volumio-artist-detail
        artist-name="${ctx.artist || ctx.title || ""}"
        .items=${this._browseItems}
        ?loading=${this._browseLoading}
        volumio-url="${volumioUrl}"
        config-entry-id="${this._artEntryId}"
        .bio=${this._artistBio}
        .similarArtists=${this._similarArtists}
        ?bio-loading=${this._metadataLoading.bio}
        ?similar-loading=${this._metadataLoading.similar}
        @volumio-card-click=${this._onBrowseItemClick}
        @volumio-card-play=${this._onBrowseItemPlay}
        @volumio-similar-artist-click=${this._onSimilarArtistClick}
      ></volumio-artist-detail>
    `;
  }

  _renderSearchView(s, volumioUrl) {
    return html`
      <volumio-search-results
        .results=${this._searchResults}
        ?loading=${this._searchLoading}
        query="${this._searchQuery}"
        volumio-url="${volumioUrl}"
        config-entry-id="${this._artEntryId}"
        current-uri="${s.uri}"
        @volumio-card-click=${this._onBrowseItemClick}
        @volumio-card-play=${this._onBrowseItemPlay}
        @volumio-track-click=${this._onTrackPlay}
      ></volumio-search-results>
    `;
  }

  _renderPlaceholder(title, icon, description) {
    return html`
      <div class="placeholder-view">
        <litgui-icon icon="${icon}"></litgui-icon>
        <div class="view-title">${title}</div>
        <div class="view-desc">${description}</div>
      </div>
    `;
  }

  _renderPlaylistList() {
    return html`
      <volumio-playlist-list
        .playlists=${this._playlistItems}
        ?loading=${this._playlistLoading}
      ></volumio-playlist-list>
    `;
  }

  _renderPlaylistDetail() {
    const ctx = this._playlistDetailContext || {};
    const s = this._adapter.getState();
    const volumioUrl = this._adapter.getVolumioUrl();
    return html`
      <volumio-playlist-detail
        playlist-name="${ctx.name || ""}"
        playlist-uri="${ctx.uri || ""}"
        .tracks=${this._playlistDetailItems}
        ?loading=${this._playlistLoading}
        current-uri="${s.uri}"
        volumio-url="${volumioUrl}"
        config-entry-id="${this._artEntryId}"
        @volumio-track-click=${this._onTrackPlay}
      ></volumio-playlist-detail>
    `;
  }

  _renderFavorites() {
    const s = this._adapter.getState();
    const volumioUrl = this._adapter.getVolumioUrl();
    return html`
      <volumio-favorites-view
        .items=${this._favoritesItems}
        ?loading=${this._favoritesLoading}
        current-uri="${s.uri}"
        volumio-url="${volumioUrl}"
        config-entry-id="${this._artEntryId}"
        @volumio-track-click=${this._onTrackPlay}
      ></volumio-favorites-view>
    `;
  }

  _renderHistory() {
    const s = this._adapter.getState();
    const volumioUrl = this._adapter.getVolumioUrl();
    return html`
      <volumio-history-view
        .history=${this._history}
        current-uri="${s.uri}"
        volumio-url="${volumioUrl}"
        config-entry-id="${this._artEntryId}"
        @volumio-track-click=${this._onTrackPlay}
      ></volumio-history-view>
    `;
  }

  _renderSettings() {
    return html`
      <volumio-settings-panel
        click-action="${this._settingClickAction}"
        ?queue-thumbnails=${this._settingQueueThumbnails}
        browse-view-mode="${this._settingBrowseViewMode}"
        .standalone=${this._mode === "volumio"}
        .app=${this._mode === "app"}
        .remote=${this._mode === "app" ? { litnet: this.appPlayer?.litnet, player: this.appPlayer?.playerId } : null}
        .cloudStatus=${this._cloudStatus}
        .cloudPairPending=${this._cloudPairPending}
        .cloudPairError=${this._cloudPairError}
        site-origin=${this._mode === "cloud" ? siteOrigin() : ""}
        .haCloud=${this._haCloudAllowed() ? this._haCloudPlayers() : null}
        ui-port="${typeof window !== "undefined" && window.location ? window.location.port : ""}"
        .aboutInfo=${{
          volumioUrl: this._mode === "app" ? this._adapter.getActiveDevice()?.host : this._adapter.getVolumioUrl(),
          entityId: this._adapter.entityId,
          version: APP_VERSION,
        }}
      ></volumio-settings-panel>
    `;
  }

  // ── Event Handlers ────────────────────────────────────────

  _onNavigate(e) {
    const { view, source, sourceUri, artist, album, pluginName } = e.detail || {};
    if (!view) return;
    const prevView = this._activeView;

    if (this._isMobile) {
      this._showQueue = false;
      this._showNavFlyout = false;
    }

    switch (view) {
      case "browse":
        this._activeView = "browse";
        this._showNavFlyout = false;
        this._searchTrail = [];
        // Clear search when explicitly going to browse
        this._searchQuery = "";
        this._searchResults = null;
        // If source is specified, browse into it
        if (sourceUri) {
          this._activeSourceUri = sourceUri || "";
          this._browseStack = [];
          this._browseTo(sourceUri, source || "Browse");
        } else if (this._browseStack.length === 0) {
          // Reset to source grid
          this._dropList("browse");
          this._activeSourceUri = "";
          this._browseItems = [];
        }
        break;

      case "album-detail":
        if (album) {
          const currentState = this._adapter.getState();
          const service = currentState.source || "";
          const albumArtist = currentState.artist || "";
          this._enterAlbumDetail({
            title: album,
            artist: albumArtist,
            albumart: currentState.rawAlbumart || "",
            uri: "",
            service,
            searchTrail: [
              { title: "Now Playing", uri: "__now_playing__", view: "now-playing" },
              { title: album, uri: "", view: "album-detail" },
            ],
          });
        } else {
          this._activeView = "album-detail";
          this._showNavFlyout = false;
        }
        break;

      case "artist-detail":
        if (artist) {
          const currentState = this._adapter.getState();
          const service = currentState.source || "";
          const artistUri = `globalUriArtist/${artist}`;
          this._enterArtistDetail({
            artist,
            uri: artistUri,
            service,
            searchTrail: [
              { title: "Now Playing", uri: "__now_playing__", view: "now-playing" },
              { title: artist, uri: artistUri, view: "artist-detail", service },
            ],
          });
        } else {
          this._activeView = "artist-detail";
          this._showNavFlyout = false;
        }
        break;

      case "playlists":
        this._activeView = "playlists";
        this._showNavFlyout = false;
        this._searchQuery = "";
        this._searchResults = null;
        this._searchTrail = [];
        this._loadPlaylists();
        break;

      case "favorites":
        this._activeView = "favorites";
        this._showNavFlyout = false;
        this._searchQuery = "";
        this._searchResults = null;
        this._searchTrail = [];
        this._loadFavorites();
        break;

      default:
        this._activeView = view;
        this._showNavFlyout = false;
        this._searchQuery = "";
        this._searchResults = null;
        this._searchTrail = [];
        break;
    }

    if (this._activeView !== prevView) {
      this._pushHistorySentinel();
    }
  }

  _onToggleNav() {
    if (this._navMode === "hidden") {
      this._showNavFlyout = !this._showNavFlyout;
    } else if (this._navMode === "collapsed") {
      this._navMode = "pinned";
    } else {
      this._navMode = "collapsed";
    }
  }

  _onNavPin(e) {
    this._navMode = e.detail.pinned ? "pinned" : "collapsed";
    this._showNavFlyout = false;
  }

  _onToggleQueue() {
    this._showQueue = !this._showQueue;
  }

  _onBack() {
    // In-app back invalidates the armed sentinel: the entry stays in
    // history, but its eventual pop is recognized as stale and ignored.
    this._sentinelArmed = false;
    if (this._searchTrail.length > 0 && (this._activeView === "album-detail" || this._activeView === "artist-detail")) {
      // Pop the search trail
      if (this._searchTrail.length > 1) {
        // Go back one level in the search trail
        this._searchTrail = this._searchTrail.slice(0, -1);
        const prev = this._searchTrail[this._searchTrail.length - 1];
        if (prev.view === "artist-detail") {
          this._activeView = "artist-detail";
          this._browseContext = prev;
          this._browseToArtist(prev.uri, prev.title, prev.service || "");
        } else if (prev.view === "album-detail") {
          // Restore the album. The trail entry doesn't carry the album's
          // artist or albumart — we'd need them for _enterAlbumDetail's
          // metadata fetch. _loadBrowseItems will repopulate _browseContext
          // (including artist) when the browse response info.type is
          // "album", and EDIT 12's _fetchAlbumMetadata call there will then
          // fire with the correct artist+title. For the brief moment before
          // that resolves, set a minimal _browseContext so the album-detail
          // view doesn't render with the previous album's header.
          this._activeView = "album-detail";
          this._browseContext = {
            title: prev.title || "",
            artist: "",
            albumart: "",
            uri: prev.uri || "",
            service: prev.service || "",
          };
          if (prev.uri) {
            this._loadBrowseItems(prev.uri);
          }
        } else if (prev.view === "playlist-detail") {
          // Defensive: no trail-push site currently uses view:
          // "playlist-detail", but if one is added later (e.g. clicking
          // an artist from inside playlist-detail), this branch ensures
          // Back navigation restores the playlist instead of dumping the
          // user to browse with a cleared trail. Mirror of T43's
          // album-detail branch.
          this._activeView = "playlist-detail";
          this._browseContext = {
            title: prev.title || "",
            uri: prev.uri || "",
            service: prev.service || "",
          };
          if (prev.uri) {
            this._loadBrowseItems(prev.uri);
          }
        } else if (prev.view === "now-playing") {
          this._activeView = "now-playing";
          this._searchTrail = [];
        } else {
          // Back to search results
          this._activeView = "browse";
          this._searchTrail = [];
        }
      } else {
        const origin = this._searchTrail[0];
        if (origin && origin.view === "now-playing") {
          this._activeView = "now-playing";
        } else {
          this._activeView = "browse";
        }
        this._searchTrail = [];
      }
      return;
    }
    if (this._searchQuery) {
      this._searchQuery = "";
      this._searchResults = null;
      this._searchTrail = [];
      return;
    }
    if (this._activeView === "playlist-detail") {
      this._activeView = "playlists";
      return;
    }
    if (this._activeView === "album-detail" || this._activeView === "artist-detail") {
      // Go back to browse view
      this._activeView = "browse";
      return;
    }
    if (this._browseStack.length > 1) {
      // Pop the browse stack and re-browse the parent
      this._browseStack = this._browseStack.slice(0, -1);
      const parent = this._browseStack[this._browseStack.length - 1];
      this._loadBrowseItems(parent.uri);
    } else if (this._browseStack.length === 1) {
      // Back to source grid
      this._dropList("browse");
      this._browseStack = [];
      this._browseItems = [];
      this._activeSourceUri = "";
    } else if (this._activeView !== "now-playing") {
      this._activeView = "now-playing";
    }
  }

  // ── Multi-device (issue #38) ──────────────────────────────

  /**
   * HA: the active device is known but its entity is unavailable; phone app: the player can't be
   * reached and there is no last state to show. Shown
   * instead of now-playing's loading skeleton, which stays for the
   * moment before the device list arrives.
   */
  _isActiveDeviceOffline(s) {
    if (s.state !== "unavailable" || !(this._mode === "ha" || this._adapter.offline)) return false;
    return !!this._adapter.getActiveDevice();
  }

  _renderDeviceOffline() {
    const name = this._adapter.getActiveDevice().name || "Your Volumio";
    const others = this._devices.filter((d) => d.config_entry_id !== this._activeDeviceId);
    return html`
      <div class="device-offline" role="status">
        <litgui-icon icon="mdi:speaker-multiple"></litgui-icon>
        <div class="message">${name} is offline</div>
        <div class="hint">${this._mode === "app" ? "This phone" : "Home Assistant"} can't reach it right now.</div>
        ${others.length > 0 || this._mode === "app" ? html`
          <button class="browse-btn" @click=${this._onOfflineSwitchDevice}>Switch device</button>
        ` : ""}
      </div>
    `;
  }

  _onOfflineSwitchDevice(e) {
    // Opens the top bar's player menu (desktop and mobile) the way the
    // picker's own keyboard activation does: focus lands on the active
    // player, so the arrows work at once. The click must stop here, or the
    // top bar's outside-click handler closes the menu at once.
    const bar = this.shadowRoot?.querySelector("volumio-top-bar");
    if (bar?.openDeviceMenu?.()) e.stopPropagation();
  }

  /** Phone app: back to the player list (app-panel.js), as from the settings. */
  _onAllPlayers() {
    this.dispatchEvent(new CustomEvent("litgui-app-players", { bubbles: true, composed: true }));
  }

  async _onDeviceChange(e) {
    const configEntryId = e?.detail?.config_entry_id;
    if (!configEntryId) return;
    // Forwarded even for the active device: the adapter records it as the
    // user's pick (kept while offline, saved) without resubscribing.
    // Otherwise it handles unsubscribe/resubscribe and fires onDevicesChange,
    // which our listener picks up to call _onActiveDeviceSwitched().
    await this._adapter.setDevice(configEntryId);
  }

  /**
   * Service caller bound to a device (default: the active one now). A
   * multi-step command uses one for every step, so a device switch
   * mid-command (HA live fallback) cannot send its later steps elsewhere.
   */
  _deviceCaller(deviceId = this._adapter.getActiveDeviceId()) {
    return (service, data = {}) => this._callService(service, data, deviceId);
  }

  /**
   * Reset per-device state when the active Volumio device changes.
   * UI prefs (nav mode, queue panel visibility, settings) are kept;
   * everything that reflects what's on the device is cleared so the
   * panel doesn't show stale data from the previous device.
   */
  _onActiveDeviceSwitched() {
    this._listAsks = {};
    this._listNotes = {};
    // Browse / search
    this._browseStack = [];
    this._browseItems = [];
    this._browseLoading = false;
    this._browseContext = null;
    // Metadata (bio/similar/story/credits) — clear so stale device-A
    // data doesn't flash when switching to device B.
    this._artistBio = null;
    this._similarArtists = [];
    this._albumStory = null;
    this._albumCredits = [];
    this._metadataLoading = { bio: false, similar: false, story: false, credits: false };
    this._metadataArtistKey = null;
    this._metadataAlbumKey = null;
    this._browseSources = [];
    this._activeSourceUri = "";
    this._searchResults = null;
    this._searchLoading = false;
    this._searchQuery = "";
    this._searchTrail = [];
    // Playlists / favorites views
    this._playlistItems = [];
    this._playlistDetailItems = [];
    this._playlistDetailContext = null;
    this._playlistLoading = false;
    this._favoritesItems = [];
    this._favoritesLoading = false;
    this._favoritesCache = [];
    // Now-playing favorite indicator
    this._isFavorite = false;
    this._lastUri = null;
    // Queue UI state
    this._queue = [];
    this._queueConfirmClear = false;
    this._queueSaveOpen = false;
    this._queueSaveName = "";
    this._dragIndex = -1;
    this._dragOverIndex = -1;
    // Context menu / toast
    this._ctxOpen = false;
    this._ctxItems = [];
    this._ctxTarget = null;
    this._ctxPlaylists = [];
    this._toastOpen = false;
    this._toastMessage = "";
    this._toastUndo = null;
    this._toastUndoData = null;
    // Land on Now Playing for the new device
    this._activeView = "now-playing";
    // Re-fetch sources for the new device
    if (this._adapter.ready) {
      this._fetchBrowseSources();
    }
  }

  // ── Browse Methods ────────────────────────────────────────

  async _fetchBrowseSources() {
    if (!this._adapter.ready) return;
    try {
      const result = await this._callService("get_browse_sources", {});
      const sources = result?.response?.sources || [];
      if (sources.length > 0) {
        this._browseSources = sources;
      }
    } catch (err) {
      console.warn("[volumio-panel] get_browse_sources failed:", err.message);
    }
  }

  _getNavSources() {
    // Use real browse sources if available, fall back to entity source_list
    if (this._browseSources.length > 0) {
      return this._browseSources;
    }
    const s = this._adapter.getState();
    const sourceList = s._raw?.source_list || [];
    return sourceList.map(name => ({
      name,
      plugin_name: name.toLowerCase().replace(/\s+/g, ""),
      plugin_type: "music_service",
      uri: "",
      albumart: "",
    }));
  }

  async _browseTo(uri, title) {
    this._pushHistorySentinel();
    this._browseStack = [...this._browseStack, { uri, title }];
    await this._loadBrowseItems(uri);
  }

  async _browseToArtist(uri, name, service) {
    this._dropList("browse");
    this._browseLoading = true;
    try {
      // If using fallback globalUriArtist and we know the service,
      // resolve to a source-specific artist URI via search.
      if (service && uri.startsWith("globalUriArtist/")) {
        const context = this._browseContext;
        const resolved = await this._resolveArtistUri(name, service);
        if (this._browseContext !== context) return; // the user went on
        if (resolved) {
          uri = resolved;
          // Update context and trail so breadcrumbs use the resolved URI
          if (this._browseContext) {
            this._browseContext = { ...this._browseContext, uri };
          }
          if (this._searchTrail.length > 0) {
            const trail = [...this._searchTrail];
            const last = trail[trail.length - 1];
            if (last.view === "artist-detail") {
              trail[trail.length - 1] = { ...last, uri };
              this._searchTrail = trail;
            }
          }
        }
      }

      const result = await this._askList("browse", "browse", { uri });
      if (!result) return;
      const nav = result?.response?.navigation || result?.navigation || {};
      const lists = nav.lists || [];
      const items = [];
      for (const list of lists) {
        if (list.items) {
          for (const item of list.items) {
            // Filter out individual tracks — only show navigable items
            if (item.type !== "song" && item.type !== "track") {
              items.push(item);
            }
          }
        }
      }
      this._browseItems = items;
    } catch (err) {
      console.error("[volumio-panel] Artist browse failed:", err);
      this._browseItems = [];
    }
    this._browseLoading = false;
  }

  /**
   * Search Volumio to find a source-specific artist URI.
   * Returns the URI if an exact match is found, null otherwise.
   */
  async _fetchArtistMetadata(artistName) {
    if (!artistName) {
      this._artistBio = null;
      this._similarArtists = [];
      this._metadataArtistKey = null;
      return;
    }
    // Same-target guard — avoids redundant REST calls on Back, breadcrumb
    // clicks on the current view, and same-album _loadBrowseItems re-fires.
    if (this._metadataArtistKey === artistName) return;
    this._metadataArtistKey = artistName;
    this._artistBio = null;
    this._similarArtists = [];
    this._metadataLoading = { ...this._metadataLoading, bio: true, similar: true };
    const [bio, similar] = await Promise.allSettled([
      this._adapter.fetchArtistBio(artistName),
      this._adapter.fetchSimilarArtists(artistName),
    ]);
    this._artistBio = bio.status === "fulfilled" ? bio.value : null;
    this._similarArtists = similar.status === "fulfilled" ? similar.value : [];
    this._metadataLoading = { ...this._metadataLoading, bio: false, similar: false };
  }

  async _fetchAlbumMetadata(artistName, albumName) {
    if (!artistName || !albumName) {
      this._albumStory = null;
      this._albumCredits = [];
      this._metadataAlbumKey = null;
      return;
    }
    // Null byte separator (via fromCharCode to avoid escape-mangling on edit).
    const SEP = String.fromCharCode(0);
    const key = artistName + SEP + albumName;
    // Same-target guard — avoids redundant REST calls on Back, breadcrumb
    // clicks on the current view, and _loadBrowseItems re-fires on the
    // same album.
    if (this._metadataAlbumKey === key) return;
    this._metadataAlbumKey = key;
    this._albumStory = null;
    this._albumCredits = [];
    this._metadataLoading = { ...this._metadataLoading, story: true, credits: true };
    const [story, credits] = await Promise.allSettled([
      this._adapter.fetchAlbumStory(artistName, albumName),
      this._adapter.fetchAlbumCredits(artistName, albumName),
    ]);
    this._albumStory = story.status === "fulfilled" ? story.value : null;
    this._albumCredits = credits.status === "fulfilled" ? credits.value : [];
    this._metadataLoading = { ...this._metadataLoading, story: false, credits: false };
  }

  /**
   * Single source of truth for entering artist-detail view.
   * Sets activeView, browseContext, searchTrail (if provided), kicks off
   * metadata fetch in parallel with the existing browse.
   * pushHistory: false for backward/lateral callers (breadcrumbs) so they
   *   don't arm a browser-back sentinel.
   */
  _enterArtistDetail({ artist, uri, service, searchTrail, pushHistory = true }) {
    if (pushHistory) this._pushHistorySentinel();
    this._activeView = "artist-detail";
    this._showNavFlyout = false;
    this._browseContext = {
      title: artist,
      artist: artist,
      uri: uri,
      service: service || "",
    };
    if (searchTrail !== undefined) {
      this._searchTrail = searchTrail;
    }
    this._fetchArtistMetadata(artist);
    this._browseToArtist(uri, artist, service || "");
  }

  /**
   * Single source of truth for entering album-detail view.
   * skipLoad: when true, no _loadBrowseItems / _resolveAndBrowseAlbum is
   *   triggered — caller is responsible (used for context-menu go_to_album
   *   when no URI can be constructed).
   * pushHistory: false for backward/lateral callers (breadcrumbs) so they
   *   don't arm a browser-back sentinel.
   */
  _enterAlbumDetail({ title, artist, albumart, uri, service, searchTrail, skipLoad, pushHistory = true }) {
    if (pushHistory) this._pushHistorySentinel();
    this._activeView = "album-detail";
    this._showNavFlyout = false;
    this._browseContext = {
      title: title,
      artist: artist || "",
      albumart: albumart || "",
      uri: uri || "",
      service: service || "",
    };
    this._dropList("browse");
    this._browseLoading = false;
    this._browseItems = [];
    if (searchTrail !== undefined) {
      this._searchTrail = searchTrail;
    }
    this._fetchAlbumMetadata(artist || "", title);
    if (skipLoad) return;
    if (uri) {
      this._loadBrowseItems(uri);
    } else if (artist) {
      this._browseLoading = true;
      this._resolveAndBrowseAlbum(title, artist, service || "");
    }
  }

  /**
   * Click handler for similar-artist tiles AND for clickable credit names
   * (both dispatch the same volumio-similar-artist-click event).
   * Routes to _enterArtistDetail using the service from the current
   * browse context (similar artists and credits inherit context from
   * the album/artist view they were clicked from).
   */
  _onSimilarArtistClick(e) {
    const { artist, uri } = e.detail || {};
    if (!artist || !uri) return;
    const service = this._browseContext?.service || "";
    // Similar-artist and credit-name clicks are FORWARD navigations —
    // always push onto the trail so Back returns to the previous view.
    // If no trail exists yet (e.g. came from Now Playing → artist
    // without going through search), seed it with the current view
    // before pushing the new artist so Back has somewhere to return to.
    let trail = this._searchTrail.slice();
    if (trail.length === 0) {
      // No prior trail — seed from current browse context.
      const ctx = this._browseContext || {};
      const currentView = this._activeView;
      if (currentView === "artist-detail" || currentView === "album-detail") {
        trail.push({
          title: ctx.title || ctx.artist || "",
          uri: ctx.uri || "",
          view: currentView,
          service: ctx.service || "",
        });
      }
    }
    trail.push({ title: artist, uri, view: "artist-detail", service });
    this._enterArtistDetail({ artist, uri, service, searchTrail: trail });
  }

  async _resolveArtistUri(artistName, service) {
    try {
      const result = await this._callService("search", { query: artistName });
      const nav = result?.response?.navigation || result?.navigation || {};
      const lists = nav.lists || [];
      const nameLower = artistName.toLowerCase();
      for (const list of lists) {
        // Only look in artist-result lists (e.g. "QOBUZ Artists",
        // "TIDAL Artists", "Found 1 Artist 'Foo Fighters'")
        const listTitle = (list.title || "").toLowerCase();
        if (!listTitle.includes("artist")) continue;
        if (!list.items) continue;
        for (const item of list.items) {
          if (
            item.service === service &&
            item.title?.toLowerCase() === nameLower
          ) {
            return item.uri;
          }
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Search Volumio to find a source-specific album URI.
   * Matches service + exact album title + artist name.
   */
  async _resolveAlbumUri(albumName, artistName, service) {
    try {
      const result = await this._callService("search", { query: albumName });
      const nav = result?.response?.navigation || result?.navigation || {};
      const lists = nav.lists || [];
      const albumLower = albumName.toLowerCase();
      const artistLower = artistName.toLowerCase();

      // Pass 1: exact match — service + album + artist
      for (const list of lists) {
        const listTitle = (list.title || "").toLowerCase();
        if (!listTitle.includes("album")) continue;
        if (!list.items) continue;
        for (const item of list.items) {
          if (
            item.service === service &&
            item.title?.toLowerCase() === albumLower &&
            item.artist?.toLowerCase() === artistLower
          ) {
            return item;
          }
        }
      }

      // Pass 2: same service, album title only (artist might differ)
      for (const list of lists) {
        const listTitle = (list.title || "").toLowerCase();
        if (!listTitle.includes("album")) continue;
        if (!list.items) continue;
        for (const item of list.items) {
          if (
            item.service === service &&
            item.title?.toLowerCase() === albumLower
          ) {
            return item;
          }
        }
      }

      // Pass 3: any service, album + artist match
      for (const list of lists) {
        const listTitle = (list.title || "").toLowerCase();
        if (!listTitle.includes("album")) continue;
        if (!list.items) continue;
        for (const item of list.items) {
          if (
            item.title?.toLowerCase() === albumLower &&
            item.artist?.toLowerCase() === artistLower
          ) {
            return item;
          }
        }
      }

      return null;
    } catch {
      return null;
    }
  }

  /**
   * Resolve an album URI via search and browse it.
   * For local library (mpd), constructs URI directly.
   */
  async _resolveAndBrowseAlbum(albumName, artistName, service) {
    const context = this._browseContext;
    try {
      let albumUri = "";

      // Always try search-based resolution first
      if (albumName) {
        const resolved = await this._resolveAlbumUri(albumName, artistName, service);
        if (this._browseContext !== context) return; // the user went on
        if (resolved) {
          albumUri = resolved.uri || "";
          if (resolved.albumart) {
            this._browseContext = { ...this._browseContext, albumart: resolved.albumart };
          }
        }
      }

      // Fallback for mpd: try direct URI construction
      if (!albumUri && service === "mpd" && artistName && albumName) {
        albumUri = `albums://${encodeURIComponent(artistName)}/${encodeURIComponent(albumName)}`;
      }

      if (albumUri) {
        this._browseContext = { ...this._browseContext, uri: albumUri };
        if (this._searchTrail.length > 0) {
          const trail = [...this._searchTrail];
          const last = trail[trail.length - 1];
          if (last.view === "album-detail") {
            trail[trail.length - 1] = { ...last, uri: albumUri };
            this._searchTrail = trail;
          }
        }
        await this._loadBrowseItems(albumUri);
      } else {
        this._browseLoading = false;
      }
    } catch {
      this._browseLoading = false;
    }
  }

  async _loadBrowseItems(uri) {
    if (!this._adapter.ready) return;
    this._browseLoading = true;
    this._browseItems = [];
    const view = this._activeView;
    const stack = this._browseStack;
    const query = this._searchQuery;

    try {
      const result = await this._askList("browse", "browse", { uri });
      if (!result) return;
      const nav = result?.response?.navigation || result?.navigation || {};
      const info = nav.info || null;
      const lists = nav.lists || [];
      const items = [];
      for (const list of lists) {
        if (list.items) items.push(...list.items);
      }
      this._browseItems = items;

      // Promote to album-detail when the response describes an album.
      // Detection: info.type === "album" (mpd canonical) OR info has an
      // album+artist pair and the body is a track list (qobuz returns
      // info.type:"song" for an album URI but populates info.album).
      const looksLikeAlbum =
        !!info &&
        (info.type === "album" ||
          (!!info.album &&
            !!info.artist &&
            items.length > 0 &&
            items.every((it) => it && it.type === "song")));
      // Only where it was asked: not over a view or a search the user opened meanwhile.
      const stayed =
        this._activeView === view && view !== "now-playing" && this._browseStack === stack && this._searchQuery === query;
      if (looksLikeAlbum && stayed) {
        // Resolve info.albumart against volumio_url. The album-detail
        // component renders <img src="${albumArt}"> directly — for raw
        // /albumart?... paths we must produce an absolute URL.
        const volumioUrl = this._adapter.getVolumioUrl();
        const albumTitle = info.title || info.album || "";
        const albumArtist = info.artist || "";
        this._browseContext = {
          title: albumTitle,
          artist: albumArtist,
          albumart: resolveArt(info.albumart || "", volumioUrl, this._artEntryId),
          uri: info.uri || uri,
          service: info.service || "",
        };
        this._activeView = "album-detail";
        // Fire metadata fetch (no-op if same album is already loaded
        // thanks to _metadataAlbumKey guard).
        this._fetchAlbumMetadata(albumArtist, albumTitle);
      }
    } catch (err) {
      console.error("[volumio-panel] Browse failed:", err);
      this._browseItems = [];
    }
    this._browseLoading = false;
  }

  // ── Playlist Methods ────────────────────────────────────────

  async _loadPlaylists() {
    if (!this._adapter.ready) return;
    this._playlistLoading = true;
    try {
      const result = await this._askList("playlists", "browse", { uri: "playlists" });
      if (!result) return;
      const nav = result?.response?.navigation || result?.navigation || {};
      const lists = nav.lists || [];
      const items = [];
      for (const list of lists) {
        if (list.items) items.push(...list.items);
      }
      this._playlistItems = items;
    } catch (err) {
      console.error("[volumio-panel] Load playlists failed:", err);
      this._playlistItems = [];
    }
    this._playlistLoading = false;
  }

  async _loadPlaylistDetail(uri) {
    if (!this._adapter.ready) return;
    this._playlistLoading = true;
    this._playlistDetailItems = [];
    try {
      const result = await this._askList("playlist", "browse", { uri });
      if (!result) return;
      const nav = result?.response?.navigation || result?.navigation || {};
      const lists = nav.lists || [];
      const items = [];
      for (const list of lists) {
        if (list.items) items.push(...list.items);
      }
      this._playlistDetailItems = items;
    } catch (err) {
      console.error("[volumio-panel] Load playlist detail failed:", err);
      this._playlistDetailItems = [];
    }
    this._playlistLoading = false;
  }

  // ── Playlist Event Handlers ─────────────────────────────────

  _onPlaylistSelect(e) {
    const { name, uri } = e.detail;
    this._pushHistorySentinel();
    this._playlistDetailContext = { name, uri };
    this._activeView = "playlist-detail";
    this._loadPlaylistDetail(uri);
  }

  async _onPlaylistCreate(e) {
    const { name } = e.detail;
    try {
      await this._callService("playlist_create", { name });
      this._showToast(`Playlist "${name}" created`);
      this._loadPlaylists();
    } catch (err) {
      console.error("[volumio-panel] Create playlist failed:", err);
      this._showFailure(err, "Failed to create playlist");
    }
  }

  async _onPlaylistPlay(e) {
    await this._playNow("playlist_play", { name: e.detail.name });
  }

  async _onPlaylistEnqueue(e) {
    const { name } = e.detail;
    try {
      await this._callService("playlist_enqueue", { name });
      this._refreshQueue();
      this._showToast(`Playlist "${name}" added to queue`);
    } catch (err) {
      console.error("[volumio-panel] Enqueue playlist failed:", err);
    }
  }

  async _onPlaylistDelete(e) {
    const { name } = e.detail;
    try {
      await this._callService("playlist_delete", { name });
      this._showToast(`Playlist "${name}" deleted`);
      // If we're on the detail view of the deleted playlist, go back
      if (this._activeView === "playlist-detail" && this._playlistDetailContext?.name === name) {
        this._activeView = "playlists";
      }
      this._loadPlaylists();
    } catch (err) {
      console.error("[volumio-panel] Delete playlist failed:", err);
      this._showFailure(err, "Failed to delete playlist");
    }
  }

  async _onPlaylistRemoveTrack(e) {
    const { playlistName, uri, service } = e.detail;
    try {
      await this._callService("playlist_remove_track", {
        name: playlistName,
        uri,
        service: service || undefined,
      });
      this._showToast("Track removed from playlist");
      // Refresh the playlist detail
      if (this._playlistDetailContext?.uri) {
        this._loadPlaylistDetail(this._playlistDetailContext.uri);
      }
    } catch (err) {
      console.error("[volumio-panel] Remove track from playlist failed:", err);
      this._showFailure(err, "Failed to remove track");
    }
  }

  // ── Favorites Methods ───────────────────────────────────────

  async _loadFavorites() {
    if (!this._adapter.ready) return;
    this._favoritesLoading = true;
    try {
      const result = await this._askList("favorites", "favorites_list");
      if (!result) return;
      const items = result?.response?.items || [];
      this._favoritesItems = items;
      this._favoritesCache = items;
    } catch (err) {
      console.error("[volumio-panel] Load favorites failed:", err);
      this._favoritesItems = [];
    }
    this._favoritesLoading = false;
  }

  // ── History Methods ─────────────────────────────────────────

  _recordHistory(state) {
    if (!state.title || state.state === "unavailable") return;
    const now = Date.now();
    let history = [...this._history];

    // Dedup: if same URI within 60s, update timestamp instead of adding
    const recent = history[0];
    if (recent && recent.uri === state.uri && (now - recent.timestamp) < 60000) {
      history[0] = { ...recent, timestamp: now };
    } else {
      const entry = {
        uri: state.uri,
        title: state.title,
        artist: state.artist,
        album: state.album,
        // Raw Volumio albumart path — resolves at render time via
        // resolveArt(). Never store HA proxy URLs here; their
        // embedded auth tokens expire on HA restart.
        albumart: state.rawAlbumart || "",
        service: state.source,
        trackType: state.trackType,
        samplerate: state.samplerate,
        bitdepth: state.bitdepth,
        timestamp: now,
      };
      history.unshift(entry);
    }

    // Cap at 500
    if (history.length > 500) {
      history = history.slice(0, 500);
    }

    this._history = history;
    if (!safeSet(this._historyKey, JSON.stringify(history))) {
      // localStorage may be full — trim and retry (silent on second failure)
      history = history.slice(0, 250);
      this._history = history;
      safeSet(this._historyKey, JSON.stringify(history));
    }
  }

  _onHistoryClear() {
    this._history = [];
    safeRemove(this._historyKey);
    this._showToast("History cleared");
  }

  // ── Settings Methods ────────────────────────────────────────

  _onSettingChange(e) {
    const { key, value } = e.detail;
    switch (key) {
      case "clickAction":
        this._settingClickAction = value;
        safeSet("volumio-default-click", value);
        break;
      case "queueThumbnails":
        this._settingQueueThumbnails = value;
        safeSet("volumio-queue-thumbnails", String(value));
        break;
      case "browseViewMode":
        this._settingBrowseViewMode = value;
        safeSet("volumio-browse-view-mode", value);
        break;
    }
  }

  /**
   * Switch Volumio's active UI via the appearance controller (standalone/
   * kiosk only — the dropdown that fires this is gated to _mode "volumio").
   * Fire-and-forget callMethod; Volumio replies with a toast + its own
   * reloadUi, but that reload can strand the browser on the current
   * (possibly deep-link) URL, so we explicitly navigate to root after a
   * short delay to guarantee a clean landing on the newly-selected UI.
   */
  async _onSetUi(e) {
    const { value, label } = e.detail || {};
    // Not from the phone app: there is no such page to go to, and its own page must never be left.
    if (!value || this._mode === "app") return;
    try {
      await this._adapter.callMethod(
        "controller",
        "miscellanea/appearance",
        "setVolumio3UI",
        { volumio3_ui: { value, label: label || value } }
      );
    } catch (err) {
      console.error("[volumio-panel] UI switch failed:", err);
      this._showToast("Failed to switch UI");
      return;
    }
    this._showToast(`Switching to ${label || value}…`);
    // Give Volumio a moment to persist the switch and start serving the new
    // UI at root, then navigate there. Avoids the stale-URL reload that
    // leaves the browser stuck on a settings deep-link.
    setTimeout(() => {
      if (typeof window !== "undefined" && window.location) {
        // Redirect to the root web server (port 80) — NOT the current port.
        // On :7777 Express always serves LitGUI regardless of the active-UI
        // setting, so we drop the port to hit Volumio's root server, which
        // serves whichever UI was just selected. hostname (not a hardcoded
        // IP) keeps this correct on any user's device.
        window.location.href = `http://${window.location.hostname}/playback`;
      }
    }, 1500);
  }

  // ── Cloud pairing (standalone settings) ────────────────────

  /**
   * Start/stop the cloud status poll so it runs exactly while the
   * settings view is on screen: the device's own status (standalone,
   * every 5 s) or every player's, via the integration (HA admins only,
   * every 10 s). Called from updated() on every render — both branches
   * are idempotent.
   */
  _syncCloudPolling() {
    const ha = this._mode === "ha";
    const shouldPoll = (ha ? this._haCloudAllowed() : this._mode === "volumio") && this._activeView === "settings";
    if (shouldPoll && this._cloudPollTimer === null) {
      const fetch = ha ? () => this._fetchHaCloud() : () => this._fetchCloudStatus();
      // Immediate fetch on view-enter; the interval takes over from there.
      fetch();
      this._cloudPollTimer = setInterval(fetch, ha ? 10000 : 5000);
    } else if (!shouldPoll && this._cloudPollTimer !== null) {
      clearInterval(this._cloudPollTimer);
      this._cloudPollTimer = null;
    }
  }

  async _fetchCloudStatus() {
    // Adapter contract: never throws; the HA adapter returns null.
    const fetched = await this._adapter.fetchCloudStatus();
    // Suppress idle for 60s after a submit: the wrapper's 5s file poll
    // hasn't consumed the code yet — an idle overwrite would flash
    // "Not paired" mid-pair. Any real progression (claiming, running,
    // error, revoked) always wins and ends the window.
    const inWindow = this._pairSubmittedAt && Date.now() - this._pairSubmittedAt < 60000;
    if (fetched && fetched.state === "idle" && inWindow) return;
    this._pairSubmittedAt = 0;
    this._cloudStatus = fetched;
  }

  /**
   * HA: the LitGUI Cloud card is for HA admins (volumio_ws/cloud_status is
   * admin-only); for anyone else the section is hidden and never fetched.
   */
  _haCloudAllowed() {
    return this._mode === "ha" && !!this.hass?.user?.is_admin;
  }

  /** HA: every player's cloud status; a reply older than the latest request is dropped. */
  async _fetchHaCloud() {
    const seq = ++this._haCloudSeq;
    const players = await this._adapter.fetchPlayersCloud();
    if (seq === this._haCloudSeq) this._haCloud = players;
  }

  /**
   * HA settings' LitGUI Cloud card: one entry per player in the device
   * list (name, host), with its status from the last fetch — result
   * undefined until the first reply, { ok: false } when the integration
   * couldn't reach the player (or the whole fetch failed).
   */
  _haCloudPlayers() {
    const fetched = this._haCloud;
    return this._devices.map((d) => {
      let result;
      if (fetched === null) {
        result = { ok: false };
      } else if (fetched !== undefined) {
        const entry = fetched.find((p) => p && p.config_entry_id === d.config_entry_id);
        result = entry && entry.status && typeof entry.status === "object"
          ? { ok: true, status: entry.status }
          : { ok: false };
      }
      return { id: d.config_entry_id, name: d.name, host: d.host, result };
    });
  }

  /**
   * Pair-code submit from the settings panel's Cloud section (standalone
   * only — the section that fires this is gated to standalone). The
   * adapter owns the fetch. Success writes an optimistic "claiming"
   * status (T57 — the wrapper hasn't consumed the code file yet); the
   * real status poll takes over from there, with _fetchCloudStatus
   * suppressing idle overwrites for the submit window.
   */
  async _onCloudPair(e) {
    const { code, origin } = e.detail || {};
    this._cloudPairPending = true;
    this._cloudPairError = "";
    // T70 round 2 (#9): the API origin captured when the code was entered (settings-panel's
    // PairDraft), never the latest poll - the plugin answers 409 "stale" if the device has since
    // been pointed at another server.
    const result = await this._adapter.submitPairCode(code, typeof origin === "string" ? origin : undefined);
    if (result && result.ok) {
      this._pairSubmittedAt = Date.now();
      // Optimistic: the wrapper hasn't seen the code file yet — render
      // "Pairing…" now; the real status poll takes over from here.
      this._cloudStatus = {
        state: "claiming",
        detail: "code submitted",
        deviceId: (this._cloudStatus && this._cloudStatus.deviceId) || "",
      };
      this._fetchCloudStatus();
    } else {
      this._cloudPairError = pairErrorMessage(result);
      // 409 (not waiting for a code / origin changed): show the device's current state.
      if (result && result.status === 409) this._fetchCloudStatus();
    }
    this._cloudPairPending = false;
  }

  _onSourceSelect(e) {
    const { uri, name, plugin_name } = e.detail;
    this._activeSourceUri = uri || "";
    this._browseStack = [];
    this._browseTo(uri, name);
  }

  _onBrowseItemClick(e) {
    const item = e.detail;
    const type = item.type || "folder";

    // Playable types → play directly
    const playable = new Set(["song", "track", "webradio", "mywebradio", "cuesong"]);
    if (playable.has(type)) {
      this._onTrackPlay(e);
      return;
    }

    // Album type → album detail view
    if (type === "album") {
      let trail;
      if (this._searchQuery || this._searchTrail.length > 0) {
        trail = this._searchTrail.length > 0
          ? [...this._searchTrail]
          : [{ title: `Search "${this._searchQuery}"`, uri: "__search__", view: "search" }];
        if (trail.length === 1 && item.service) {
          trail.push({ title: serviceLabel(item.service), uri: "__source__", view: "source" });
        }
        trail.push({ title: item.title, uri: item.uri, view: "album-detail", service: item.service || "" });
      }
      this._enterAlbumDetail({
        title: item.title,
        artist: item.artist || "",
        albumart: item.albumart || "",
        uri: item.uri,
        service: item.service || "",
        searchTrail: trail,
      });
      return;
    }

    // Artist type → artist detail view
    if (type === "artist") {
      let trail;
      if (this._searchQuery || this._searchTrail.length > 0) {
        trail = this._searchTrail.length > 0
          ? [...this._searchTrail]
          : [{ title: `Search "${this._searchQuery}"`, uri: "__search__", view: "search" }];
        // Add source segment if this is the first item after search and has a service
        if (trail.length === 1 && item.service) {
          trail.push({ title: serviceLabel(item.service), uri: "__source__", view: "source" });
        }
        trail.push({ title: item.title, uri: item.uri, view: "artist-detail", service: item.service || "" });
      }
      this._enterArtistDetail({
        artist: item.title || "",
        uri: item.uri,
        service: item.service || "",
        searchTrail: trail,
      });
      return;
    }

    // Folder/category → browse deeper
    if (this._searchTrail.length === 0) {
      this._searchQuery = "";
      this._searchResults = null;
    }
    this._browseTo(item.uri, item.title || "Browse");
  }

  async _onBrowseItemPlay(e) {
    const item = e.detail;
    await this._playNow("replace_and_play", {
      uri: item.uri,
      title: item.title || "",
      service: item.service || "",
      artist: item.artist || "",
      albumart: item.albumart || "",
    });
  }

  async _onTrackPlay(e) {
    const item = e.detail;
    const action = this._getDefaultClickAction();
    try {
      if (action === "add_to_queue") {
        await this._callService("queue_add", {
          uri: item.uri,
          title: item.title || "",
          service: item.service || "",
          artist: item.artist || "",
          album: item.album || "",
          albumart: item.albumart || "",
        });
        this._refreshQueue();
        this._showToast("Added to queue");
      } else {
        await this._playNow("replace_and_play", {
          uri: item.uri,
          title: item.title || "",
          service: item.service || "",
          artist: item.artist || "",
          album: item.album || "",
          albumart: item.albumart || "",
          type: item.type || "song",
        });
      }
    } catch (err) {
      console.error("[volumio-panel] Track add failed:", err);
      this._showFailure(err, "Failed to add to queue");
    }
  }

  async _onAlbumPlay(e) {
    await this._playNow("replace_and_play", {
      uri: e.detail.uri,
      service: this._browseContext?.service || "",
    });
  }

  async _onAlbumAddQueue(e) {
    const { uri } = e.detail;
    // Volumio's addToQueue does NOT expand an album URI into its tracks
    // (replaceAndPlay does, but that clears the queue first — destructive).
    // We have the album's tracks already loaded in _browseItems thanks to
    // the album-detail flow, so enqueue each one individually.
    const tracks = (this._browseItems || []).filter(
      (it) => it && (it.type === "song" || it.type === "track")
    );
    if (tracks.length === 0) {
      // Fallback: best-effort single-URI add (works for mpd local files).
      try {
        await this._callService("queue_add", { uri });
        this._refreshQueue();
        this._showToast("Added to queue");
      } catch (err) {
        console.error("[volumio-panel] Album queue add failed:", err);
        this._showFailure(err, "Failed to add album");
      }
      return;
    }
    const call = this._deviceCaller();
    // Captured now: a device switch mid-loop clears _browseContext.
    const albumService = this._browseContext?.service || "";
    const albumTitle = this._browseContext?.title || "";
    try {
      for (const t of tracks) {
        await call("queue_add", {
          uri: t.uri,
          title: t.title || "",
          service: t.service || albumService,
          artist: t.artist || "",
          album: t.album || albumTitle,
          albumart: t.albumart || "",
        });
      }
      this._refreshQueue();
      this._showToast(`Added ${tracks.length} track${tracks.length === 1 ? "" : "s"} to queue`);
    } catch (err) {
      console.error("[volumio-panel] Album queue add failed:", err);
      this._showFailure(err, "Failed to add album");
    }
  }

  async _onQueueItemClick(index) {
    try {
      await this._callService("queue_play_index", { index });
    } catch (err) {
      console.error("[volumio-panel] Queue play index failed:", err);
    }
  }

  _onQueueClearClick() {
    this._queueConfirmClear = true;
  }

  async _onQueueClear() {
    this._queueConfirmClear = false;
    const s = this._adapter.getState();
    const wasPlaying = s.state === "playing" || s.state === "paused";

    try {
      if (wasPlaying && s.uri) {
        // Keep the current track. Volumio clears the queue itself before it plays the track.
        const currentTrack = {
          uri: s.uri,
          title: s.title,
          artist: s.artist,
          album: s.album,
          service: s.source,
        };
        if (!(await this._playNow("replace_and_play", currentTrack))) return;
      } else {
        await this._callService("queue_clear", {});
        this._refreshQueue();
      }
      this._showToast("Queue cleared");
    } catch (err) {
      console.error("[volumio-panel] Queue clear failed:", err);
      this._showFailure(err, "Failed to clear queue");
    }
  }

  async _onAddItemToQueue(e) {
    const item = e.detail;
    try {
      await this._callService("queue_add", {
        uri: item.uri,
        title: item.title || "",
        service: item.service || "",
        artist: item.artist || "",
        album: item.album || "",
        albumart: item.albumart || "",
      });
      this._refreshQueue();
      this._showToast("Added to queue");
    } catch (err) {
      console.error("[volumio-panel] Add to queue failed:", err);
    }
  }

  /** Fetch queue via service call and force Lit re-render with new reference. */
  async _refreshQueue() {
    if (!this._adapter.ready) return;
    const deviceId = this._adapter.getActiveDeviceId();
    const generation = this._adapter.deviceGeneration;
    try {
      const result = await this._adapter.call("queue_get", {}, deviceId);
      // Another activation meanwhile (switch, even back to this device):
      // this reply belongs to the earlier one.
      if (this._adapter.deviceGeneration !== generation) return;
      if (result?.response?.queue) {
        this._queue = result.response.queue.filter(Boolean);
      }
    } catch (err) {
      // Silent — pushQueue subscription is the primary source
    }
  }

  // ── Queue Item Actions ──────────────────────────────────────

  async _onQueueRemove(e, index) {
    e.stopPropagation();
    const removed = this._queue[index];
    const deviceId = this._adapter.getActiveDeviceId();
    const generation = this._adapter.deviceGeneration;
    try {
      await this._adapter.call("queue_remove", { index }, deviceId);
      this._refreshQueue();
      this._showRemovedToast({ item: removed, index, deviceId }, generation);
    } catch (err) {
      console.error("[volumio-panel] Queue remove failed:", err);
    }
  }

  _onQueueContextMenu(e, item, index) {
    e.preventDefault();
    e.stopPropagation();
    this._ctxTarget = { ...item, index, context: "queue" };
    this._ctxItems = this._buildContextItems("queue");
    this._ctxX = e.clientX;
    this._ctxY = e.clientY;
    this._ctxOpen = true;
  }

  _onQueueSaveStart() {
    if (this._queue.length === 0) return;
    this._queueSaveName = "";
    this._queueSaveOpen = true;
    // Focus input after render
    this.updateComplete.then(() => {
      const input = this.shadowRoot?.querySelector(".save-dialog input");
      if (input) input.focus();
    });
  }

  async _onQueueSaveConfirm() {
    const name = this._queueSaveName.trim();
    if (!name) return;
    this._queueSaveOpen = false;
    try {
      await this._callService("save_queue_to_playlist", { name });
      this._showToast(`Saved as playlist "${name}"`);
    } catch (err) {
      console.error("[volumio-panel] Save playlist failed:", err);
      this._showFailure(err, "Failed to save playlist");
    }
  }

  // ── Drag and Drop ───────────────────────────────────────────

  _onDragStart(e, index) {
    e.preventDefault();
    e.stopPropagation();
    this._dragIndex = index;
    this._dragOverIndex = -1;

    const onMove = (ev) => {
      const listEl = this.shadowRoot?.querySelector(".queue-list");
      if (!listEl) return;
      const items = listEl.querySelectorAll(".queue-item");
      let closest = -1;
      let minDist = Infinity;
      items.forEach((el, i) => {
        const rect = el.getBoundingClientRect();
        const mid = rect.top + rect.height / 2;
        const dist = Math.abs((ev.clientY || ev.touches?.[0]?.clientY || 0) - mid);
        if (dist < minDist) { minDist = dist; closest = i; }
      });
      if (closest !== this._dragOverIndex) {
        this._dragOverIndex = closest;
      }
    };

    const onEnd = async () => {
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", onEnd);
      document.removeEventListener("pointercancel", onEnd);

      const from = this._dragIndex;
      const to = this._dragOverIndex;
      this._dragIndex = -1;
      this._dragOverIndex = -1;

      if (from >= 0 && to >= 0 && from !== to) {
        try {
          await this._callService("queue_move", { from_index: from, to_index: to });
          this._refreshQueue();
        } catch (err) {
          console.error("[volumio-panel] Queue move failed:", err);
        }
      }
    };

    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", onEnd);
    document.addEventListener("pointercancel", onEnd);
  }

  // ── Context Menu ────────────────────────────────────────────

  async _onContextMenuRequest(e) {
    e.stopPropagation();
    const detail = e.detail;
    this._ctxTarget = detail;
    this._ctxItems = this._buildContextItems(detail.context || "track");
    this._ctxX = detail.x;
    this._ctxY = detail.y;
    // Open menu immediately so it never appears unresponsive even if the
    // playlist_list call is slow or hangs (Volumio's pushListPlaylist
    // doesn't always come back after rapid queue mutations). Submenu
    // populates when the fetch completes.
    this._ctxOpen = true;

    // Fetch playlists for submenu (background, non-blocking)
    try {
      const result = await this._callService("playlist_list", {});
      const playlists = result?.response?.playlists || [];
      this._ctxPlaylists = playlists.map(name => ({ key: name, label: name }));
    } catch {
      this._ctxPlaylists = [];
    }
  }

  _buildContextItems(context) {
    const items = [];

    if (context === "album") {
      items.push({ key: "play", label: "Play", icon: "mdi:play" });
      items.push({ key: "play_next", label: "Play Next", icon: "mdi:skip-next" });
      items.push({ key: "add_to_queue", label: "Add to Queue", icon: "mdi:playlist-plus" });
      items.push({ separator: true });
      items.push({ key: "add_to_favorites", label: "Add to Favorites", icon: "mdi:heart-outline" });
      items.push({ key: "add_to_playlist", label: "Add to Playlist", icon: "mdi:playlist-music", submenu: true });
      items.push({ separator: true });
      items.push({ key: "go_to_album", label: "Go to Album", icon: "mdi:album" });
      items.push({ key: "go_to_artist", label: "Go to Artist", icon: "mdi:account-music" });
    } else if (context === "album_card") {
      items.push({ key: "play", label: "Play", icon: "mdi:play" });
      items.push({ separator: true });
      items.push({ key: "add_to_favorites", label: "Add to Favorites", icon: "mdi:heart-outline" });
      items.push({ key: "add_to_playlist", label: "Add to Playlist", icon: "mdi:playlist-music", submenu: true });
      items.push({ separator: true });
      items.push({ key: "go_to_album", label: "Go to Album", icon: "mdi:album" });
      items.push({ key: "go_to_artist", label: "Go to Artist", icon: "mdi:account-music" });
    } else if (context === "queue") {
      items.push({ key: "play", label: "Play Now", icon: "mdi:play" });
      items.push({ key: "play_next", label: "Play Next", icon: "mdi:skip-next" });
      items.push({ key: "add_to_queue", label: "Add to Queue", icon: "mdi:playlist-plus" });
      items.push({ separator: true });
      items.push({ key: "add_to_favorites", label: "Add to Favorites", icon: "mdi:heart-outline" });
      items.push({ key: "add_to_playlist", label: "Add to Playlist", icon: "mdi:playlist-music", submenu: true });
      items.push({ separator: true });
      items.push({ key: "go_to_album", label: "Go to Album", icon: "mdi:album" });
      items.push({ key: "go_to_artist", label: "Go to Artist", icon: "mdi:account-music" });
      items.push({ separator: true });
      items.push({ key: "remove", label: "Remove", icon: "mdi:close" });
    } else if (context === "playlist") {
      items.push({ key: "play", label: "Play", icon: "mdi:play" });
      items.push({ key: "enqueue", label: "Enqueue", icon: "mdi:playlist-plus" });
      items.push({ separator: true });
      items.push({ key: "delete_playlist", label: "Delete Playlist", icon: "mdi:delete-outline" });
    } else if (context === "favorite") {
      items.push({ key: "play", label: "Play Now", icon: "mdi:play" });
      items.push({ key: "add_to_queue", label: "Add to Queue", icon: "mdi:playlist-plus" });
      items.push({ separator: true });
      items.push({ key: "remove_favorite", label: "Remove from Favorites", icon: "mdi:heart-off" });
      items.push({ separator: true });
      items.push({ key: "go_to_album", label: "Go to Album", icon: "mdi:album" });
      items.push({ key: "go_to_artist", label: "Go to Artist", icon: "mdi:account-music" });
    } else if (context === "history") {
      items.push({ key: "play", label: "Play Now", icon: "mdi:play" });
      items.push({ key: "add_to_queue", label: "Add to Queue", icon: "mdi:playlist-plus" });
      items.push({ separator: true });
      items.push({ key: "add_to_favorites", label: "Add to Favorites", icon: "mdi:heart-outline" });
      items.push({ key: "add_to_playlist", label: "Add to Playlist", icon: "mdi:playlist-music", submenu: true });
      items.push({ separator: true });
      items.push({ key: "go_to_album", label: "Go to Album", icon: "mdi:album" });
      items.push({ key: "go_to_artist", label: "Go to Artist", icon: "mdi:account-music" });
    } else {
      // track context (browse, album detail, search)
      items.push({ key: "play", label: "Play Now", icon: "mdi:play" });
      items.push({ key: "play_next", label: "Play Next", icon: "mdi:skip-next" });
      items.push({ key: "add_to_queue", label: "Add to Queue", icon: "mdi:playlist-plus" });
      items.push({ separator: true });
      items.push({ key: "add_to_favorites", label: "Add to Favorites", icon: "mdi:heart-outline" });
      items.push({ key: "add_to_playlist", label: "Add to Playlist", icon: "mdi:playlist-music", submenu: true });
      items.push({ separator: true });
      items.push({ key: "go_to_album", label: "Go to Album", icon: "mdi:album" });
      items.push({ key: "go_to_artist", label: "Go to Artist", icon: "mdi:account-music" });
    }

    return items;
  }

  async _onContextAction(e) {
    const { action, playlist } = e.detail;
    const item = this._ctxTarget;
    if (!item) return;
    const deviceId = this._adapter.getActiveDeviceId();
    const generation = this._adapter.deviceGeneration;
    const call = this._deviceCaller(deviceId);
    // Captured now: a device switch mid-command clears _browseContext.
    const albumService = this._browseContext?.service || "";
    const albumTitle = this._browseContext?.title || "";

    try {
      switch (action) {
        case "play":
          if (item.context === "playlist" && item.title) {
            await this._playNow("playlist_play", { name: item.title });
          } else if (item.context === "queue" && item.index != null) {
            await this._callService("queue_play_index", { index: item.index });
          } else {
            await this._playNow("replace_and_play", {
              uri: item.uri,
              title: item.title || "",
              service: item.service || "",
              artist: item.artist || "",
              album: item.album || "",
              albumart: item.albumart || "",
              type: item.type || "song",
            });
          }
          break;

        case "play_next": {
          // Determine the tracks to insert. For an album context, expand
          // from the loaded _browseItems (Volumio's addToQueue does not
          // expand album URIs); for a single track context, just the one.
          const isAlbum = item.context === "album" || item.type === "album";
          const tracks = isAlbum
            ? (this._browseItems || []).filter((it) => it && (it.type === "song" || it.type === "track"))
            : [item];
          if (tracks.length === 0) break;

          // Where the new tracks land is known only with the queue.
          if (this._adapter.queueKnown === false) await call("queue_get");
          if (this._adapter.queueKnown === false) throw new Error("the queue isn't known yet");
          const currentPos = this._adapter.getState().queuePosition ?? -1;
          const startIdx = this._queue.length; // first new track lands here
          for (const t of tracks) {
            await call("queue_add", {
              uri: t.uri,
              title: t.title || "",
              service: t.service || albumService,
              artist: t.artist || "",
              album: t.album || (isAlbum ? albumTitle : ""),
              albumart: t.albumart || "",
            });
          }
          // Move each newly-added track to right after the current track,
          // preserving order. After moving the first, indices shift.
          let target = currentPos + 1;
          for (let i = 0; i < tracks.length; i++) {
            // The next un-moved track sits at: startIdx + i (Volumio
            // appends; earlier moves don't change indices >= startIdx + i).
            const from = startIdx + i;
            if (from > target) {
              await call("queue_move", { from_index: from, to_index: target });
            }
            target += 1;
          }
          this._refreshQueue();
          this._showToast(tracks.length === 1 ? "Playing next" : `Queued ${tracks.length} tracks next`);
          break;
        }

        case "add_to_queue":
          await this._callService("queue_add", {
            uri: item.uri,
            title: item.title || "",
            service: item.service || "",
            artist: item.artist || "",
            album: item.album || "",
            albumart: item.albumart || "",
          });
          this._refreshQueue();
          this._showToast("Added to queue");
          break;

        case "add_to_favorites":
          await this._callService("favorites_add", {
            uri: item.uri,
            title: item.title || "",
            service: item.service || "",
          });
          this._showToast("Added to favorites");
          break;

        case "add_to_playlist":
          if (playlist === "__new__") {
            const name = prompt("New playlist name:");
            if (name) {
              await call("playlist_create", { name });
              await call("playlist_add_track", {
                name,
                uri: item.uri,
                service: item.service || "",
              });
              this._showToast(`Added to "${name}"`);
            }
          } else if (playlist) {
            await this._callService("playlist_add_track", {
              name: playlist,
              uri: item.uri,
              service: item.service || "",
            });
            this._showToast(`Added to "${playlist}"`);
          }
          break;

        case "go_to_album":
          if (item.album || item.title || item.albumUri) {
            // Four-tier resolution of the album URI:
            //   1. Item already represents an album (album-card → "album_card",
            //      album-detail More → "album", type === "album"): item.uri
            //      IS the album URI.
            //   2. Service track with albumUri field (queue/favorite/history
            //      from qobuz/tidal/etc. — Volumio's pushQueue includes
            //      albumUri on every service track).
            //   3. mpd track: synthesize albums://<artist>/<album>.
            //   4. None of the above: skipLoad → header-only display.
            let albumUri = "";
            const isAlbumItem =
              item.context === "album" ||
              item.context === "album_card" ||
              item.type === "album";
            if (isAlbumItem && item.uri) {
              albumUri = item.uri;
            } else if (item.albumUri) {
              albumUri = item.albumUri;
            } else if (item.service === "mpd" && item.artist && item.album) {
              albumUri = `albums://${encodeURIComponent(item.artist)}/${encodeURIComponent(item.album)}`;
            }

            const albumTitle = item.album || item.title || "";
            const albumService = item.service || "";

            // Breadcrumb construction:
            //   In search context (active query or non-empty trail): build a
            //   fresh searchTrail mirroring _onBrowseItemClick's "album"
            //   branch. Overwrites any stale _searchTrail (fixes #4).
            //   Otherwise: pass [] to clear stale _searchTrail, and when the
            //   item came from an album-grid tile, push it onto _browseStack
            //   so the breadcrumb shows the album as a tail segment (fixes
            //   #1). Other contexts (track row, queue, favorite, history)
            //   leave _browseStack alone — they don't have a meaningful
            //   parent view in the browse-stack sense.
            let searchTrail;
            if (this._searchQuery || this._searchTrail.length > 0) {
              searchTrail = this._searchTrail.length > 0
                ? [...this._searchTrail]
                : [{ title: `Search "${this._searchQuery}"`, uri: "__search__", view: "search" }];
              if (searchTrail.length === 1 && albumService) {
                searchTrail.push({ title: serviceLabel(albumService), uri: "__source__", view: "source" });
              }
              searchTrail.push({ title: albumTitle, uri: albumUri, view: "album-detail", service: albumService });
            } else {
              searchTrail = [];
              if (item.context === "album_card" && albumUri) {
                this._browseStack = [
                  ...this._browseStack,
                  { uri: albumUri, title: albumTitle },
                ];
              }
            }

            this._enterAlbumDetail({
              title: albumTitle,
              artist: item.artist || "",
              albumart: item.albumart || "",
              uri: albumUri,
              service: albumService,
              searchTrail: searchTrail,
              skipLoad: !albumUri,
            });
          }
          break;

        case "go_to_artist":
          if (item.artist) {
            const goService = item.service || "";
            const artistUri = `globalUriArtist/${item.artist}`;
            const originView = this._activeView;
            const originTitle = originView === "now-playing" ? "Now Playing" : "Browse";
            this._enterArtistDetail({
              artist: item.artist,
              uri: artistUri,
              service: goService,
              searchTrail: [
                { title: originTitle, uri: "__origin__", view: originView === "now-playing" ? "now-playing" : "browse" },
                { title: item.artist, uri: artistUri, view: "artist-detail", service: goService },
              ],
            });
          }
          break;

        case "remove":
          if (item.context === "queue" && item.index != null) {
            await call("queue_remove", { index: item.index });
            this._refreshQueue();
            this._showRemovedToast({ item, index: item.index, deviceId }, generation);
          }
          break;

        case "enqueue":
          if (item.type === "playlist" && item.title) {
            await this._callService("playlist_enqueue", { name: item.title });
            this._refreshQueue();
            this._showToast(`Playlist "${item.title}" added to queue`);
          }
          break;

        case "delete_playlist":
          if (item.title) {
            await this._callService("playlist_delete", { name: item.title });
            this._showToast(`Playlist "${item.title}" deleted`);
            if (this._activeView === "playlists") {
              this._loadPlaylists();
            }
          }
          break;

        case "remove_favorite":
          await this._callService("favorites_remove", {
            uri: item.uri,
            service: item.service || undefined,
          });
          this._showToast("Removed from favorites");
          // Refresh favorites if on that view
          if (this._activeView === "favorites") {
            this._loadFavorites();
          }
          // Also refresh the favorite heart state
          setTimeout(() => this._checkFavorite(), 500);
          break;
      }
    } catch (err) {
      console.error("[volumio-panel] Context action failed:", err);
      this._showFailure(err, "Action failed");
    }
  }

  // ── Toast ───────────────────────────────────────────────────

  /** A failed action's toast; "Player offline" (phone app) is on screen already and says why. */
  _showFailure(err, message) {
    if (err?.code !== "offline") this._showToast(message);
  }

  _showToast(message, undoAction = null) {
    this._toastMessage = message;
    this._toastUndo = undoAction;
    this._toastOpen = true;
  }

  /**
   * "Removed from queue" toast; offers Undo only while the device
   * activation the removal started under is still current.
   */
  _showRemovedToast(undoData, generation) {
    if (this._adapter.deviceGeneration === generation) {
      this._showToast("Removed from queue", "undo_queue_remove");
      this._toastUndoData = undoData;
    } else {
      this._showToast("Removed from queue");
    }
  }

  async _onToastUndo(e) {
    const { action } = e.detail;
    // Undo goes to the device the item was removed from, and only while its
    // queue is the one shown (insertIndex below reads it).
    if (
      action === "undo_queue_remove" &&
      this._toastUndoData?.deviceId === this._adapter.getActiveDeviceId()
    ) {
      const { item, index, deviceId } = this._toastUndoData;
      const call = this._deviceCaller(deviceId);
      try {
        // Capture the queue length BEFORE queue_add — this is where the
        // newly added item will land server-side. Reading this._queue.length
        // AFTER the await races with pushQueue updates landing during the
        // service call, which can read N+1 instead of N and cause the move
        // to fail or move the wrong item. (T39 / A6)
        const insertIndex = this._queue.length;
        await call("queue_add", {
          uri: item.uri,
          title: item.title || item.name || "",
          service: item.service || "",
          artist: item.artist || "",
          album: item.album || "",
          albumart: item.albumart || "",
        });
        // Move it back to its original position if it isn't already there.
        if (index < insertIndex) {
          await call("queue_move", { from_index: insertIndex, to_index: index });
        }
        this._refreshQueue();
      } catch (err) {
        console.error("[volumio-panel] Undo failed:", err);
      }
    }
    this._toastUndoData = null;
  }

  // ── Default Click Action ────────────────────────────────────

  _getDefaultClickAction() {
    return this._settingClickAction;
  }

  _onBreadcrumbClick(e) {
    const { index } = e.detail;
    // Pop back to the clicked breadcrumb level
    this._browseStack = this._browseStack.slice(0, index + 1);
    const current = this._browseStack[this._browseStack.length - 1];
    if (this._activeView !== "browse") {
      this._activeView = "browse";
    }
    this._loadBrowseItems(current.uri);
  }

  // ── Search Methods ────────────────────────────────────────

  async _onSearch(e) {
    const { query } = e.detail;
    if (!query || query.length < 2) return;
    if (!this._adapter.ready) return;

    // Sentinel only when the search overlay opens (empty → non-empty),
    // not on every keystroke refining an active search.
    if (!this._searchQuery) this._pushHistorySentinel();
    this._searchQuery = query;
    this._searchLoading = true;
    this._searchResults = null;
    this._searchTrail = [];
    // If in detail view, go back to browse so search overlay shows
    if (this._activeView === "album-detail" || this._activeView === "artist-detail") {
      this._activeView = "browse";
    }

    try {
      const result = await this._askList("search", "search", { query });
      // Null: a newer search, of the same words perhaps, has its own loading
      // state. Another query: the user closed the search or opened something.
      if (!result || this._searchQuery !== query) return;
      this._searchResults = result.response || result;
    } catch (err) {
      console.error("[volumio-panel] Search failed:", err);
      if (this._searchQuery !== query) return;
      this._searchResults = null;
    }
    this._searchLoading = false;
  }

  _onSearchClear() {
    // Closing search invalidates the sentinel armed when it opened.
    this._sentinelArmed = false;
    this._searchQuery = "";
    this._searchResults = null;
    this._searchLoading = false;
    this._searchTrail = [];
  }

  _onSearchBreadcrumbClick(e) {
    const { index } = e.detail;
    const seg = this._searchTrail[index];
    if (!seg) return;

    if (seg.view === "now-playing") {
      this._activeView = "now-playing";
      this._searchTrail = [];
    } else if (seg.view === "search" || seg.view === "browse" || index === 0) {
      this._activeView = "browse";
      this._searchTrail = [];
    } else if (seg.view === "artist-detail") {
      this._enterArtistDetail({
        artist: seg.title,
        uri: seg.uri,
        service: seg.service || "",
        searchTrail: this._searchTrail.slice(0, index + 1),
        pushHistory: false,
      });
    } else if (seg.view === "album-detail") {
      // Breadcrumb doesn't carry the album's artist — read from the
      // current _browseContext which is still set to this album.
      const ctxArtist = this._browseContext?.artist || "";
      this._enterAlbumDetail({
        title: seg.title,
        artist: ctxArtist,
        albumart: this._browseContext?.albumart || "",
        uri: seg.uri,
        service: seg.service || "",
        searchTrail: this._searchTrail.slice(0, index + 1),
        pushHistory: false,
      });
    }
  }

  async _onCommand(e) {
    const { command, value } = e.detail;
    const s = this._adapter.getState();
    if (s.state === "unavailable") {
      if (this._mode !== "ha") this._showToast("Couldn't reach your player.");
      if (command === "seek") e.detail.onOutcome?.("failed");
      return;
    }
    if (this._adapter.offline) {
      this._showToast("Player offline");
      if (command === "seek") e.detail.onOutcome?.("failed");
      return;
    }

    try {
      switch (command) {
        case "play_pause":
          await this._adapter.playPause();
          break;
        case "next":
          await this._adapter.next();
          break;
        case "prev":
          await this._adapter.prev();
          break;
        case "seek": {
          // T70-S: the seek always goes; its outcome then goes back to the bar that sent it (its
          // hold, not another's). The window shortcuts send no callback.
          const outcome = await this._adapter.seek(value);
          e.detail.onOutcome?.(outcome);
          break;
        }
        case "volume_set":
          await this._adapter.setVolume(value);
          break;
        case "mute_toggle":
          await this._adapter.toggleMute();
          break;
        case "shuffle_set":
          await this._adapter.setShuffle(value);
          break;
        case "repeat_set":
          await this._adapter.setRepeat(value);
          break;
        default:
          console.warn("[volumio-panel] Unknown command:", command);
      }
    } catch (err) {
      console.error("[volumio-panel] Command failed:", command, err);
      if (command === "seek") e.detail.onOutcome?.("failed");
    }
  }

  async _checkFavorite() {
    if (!this._adapter.ready) return;
    try {
      const result = await this._adapter.call("favorites_list");
      const items = isMissed(result) ? this._favoritesCache : result.response?.items || [];
      this._favoritesCache = items;
      const s = this._adapter.getState();
      this._isFavorite = !!(s.uri && items.some((it) => it?.uri === s.uri));
    } catch (err) {
      console.error("[volumio-panel] favorites_list failed:", err);
    }
  }

  async _onToggleFavorite() {
    const s = this._adapter.getState();
    if (!this._adapter.ready || !s.uri) return;

    const wasFavorite = this._isFavorite;
    this._isFavorite = !wasFavorite;

    try {
      if (wasFavorite) {
        await this._callService("favorites_remove", {
          uri: s.uri,
          service: s.source,
        });
      } else {
        await this._callService("favorites_add", {
          uri: s.uri,
          title: s.title,
          service: s.source,
        });
      }
      setTimeout(() => this._checkFavorite(), 500);
    } catch (err) {
      console.error("[volumio-panel] Favorite toggle failed:", err);
      this._isFavorite = wasFavorite;
    }
  }

  // ── Keyboard Shortcuts ────────────────────────────────────

  _onKeyDown(e) {
    const path = e.composedPath?.() || [];
    const target = path[0] || e.target;
    if (target.tagName === "INPUT" || target.tagName === "TEXTAREA") return;
    // Keys in the top bar's player picker are the picker's (any key: Space,
    // Enter, arrows with or without Shift), never playback shortcuts.
    if (path.some((n) => n?.classList?.contains?.("device-selector"))) return;
    // T70-S: a focused control (the seek bar) already handled this key.
    if (e.defaultPrevented) return;
    if (!this.isConnected) return;

    const s = this._adapter.getState();
    if (s.state === "unavailable") return;

    switch (e.key) {
      case " ":
        e.preventDefault();
        this._onCommand({ detail: { command: "play_pause" } });
        break;
      case "ArrowRight":
        if (e.shiftKey) {
          e.preventDefault();
          this._onCommand({ detail: { command: "next" } });
        } else {
          e.preventDefault();
          const pos = (s.position || 0) + 10;
          this._onCommand({ detail: { command: "seek", value: pos } });
        }
        break;
      case "ArrowLeft":
        if (e.shiftKey) {
          e.preventDefault();
          this._onCommand({ detail: { command: "prev" } });
        } else {
          e.preventDefault();
          const pos2 = Math.max(0, (s.position || 0) - 10);
          this._onCommand({ detail: { command: "seek", value: pos2 } });
        }
        break;
      case "ArrowUp":
        e.preventDefault();
        {
          const vol = Math.min(100, s.volume + 2);
          this._onCommand({ detail: { command: "volume_set", value: vol } });
        }
        break;
      case "ArrowDown":
        e.preventDefault();
        {
          const vol2 = Math.max(0, s.volume - 2);
          this._onCommand({ detail: { command: "volume_set", value: vol2 } });
        }
        break;
      case "m":
      case "M":
        this._onCommand({ detail: { command: "mute_toggle" } });
        break;
      case "s":
      case "S":
        this._onCommand({ detail: { command: "shuffle_set", value: !s.shuffle } });
        break;
      case "r":
      case "R":
        {
          const current = s.repeat;
          const next = current === "off" ? "all" : current === "all" ? "one" : "off";
          this._onCommand({ detail: { command: "repeat_set", value: next } });
        }
        break;
      case "/":
        e.preventDefault();
        this.shadowRoot?.querySelector("volumio-top-bar")
          ?.shadowRoot?.querySelector(".search-field input")
          ?.focus();
        break;
      case "Escape":
        if (this._searchQuery) {
          this._onSearchClear();
        }
        this._showNavFlyout = false;
        break;
    }
  }
}

customElements.define("volumio-panel", VolumioPanel);
