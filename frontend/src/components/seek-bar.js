/**
 * Seek Bar — elapsed time, draggable progress slider, total time (T70-S).
 *
 * Used by the full player bar and the Now Playing view. The mini bar's progress line stays
 * display-only.
 *
 * Properties:
 *   duration: number - seconds; no duration (streams / radio) hides the control
 *   position: number - seconds, as last pushed
 *   positionUpdatedAt: string - ISO datetime of that push (the thumb interpolates from it)
 *   playerState: string - "playing" | "paused" | anything else hides the control
 *   stale: boolean - T70-W / T70-T (T10): the shown track may not be the playing one; the control
 *     is inert and an interaction under way is cancelled (nothing is sent)
 *   trackKey: string - identity of the shown track (and of the device it plays on); a change cancels
 *     an interaction under way, so a seek never lands on a track the user did not see when they started
 *   collapse: boolean - take no room while hidden (Now Playing; the host's `active` attribute says
 *     whether it is shown); the full bar keeps its row so the bar does not change height
 *   stacked: boolean - track above, the two times under it (Now Playing); default is one row
 *
 * Semantics (pointer = touch, pen or mouse):
 *   - pointerdown on the track starts a drag; while it lasts only the thumb and the elapsed label
 *     move (with the finger); pushed state does not move them;
 *   - pointerup sends exactly ONE seek, to the released position; pointercancel (or losing the
 *     pointer, Escape, a stale / track change) sends none; a tap is a drag of zero length;
 *   - after the release the thumb stays at the sought position (and keeps running from it) until the
 *     device's next state arrives, that seek fails or is dropped, or HOLD_MS (the adapter's tap
 *     budget plus its longest queue wait, so a slow answer never snaps back and then jumps);
 *   - keyboard (role="slider"): arrows move +/-5 s on keydown (held keys repeat, the UI only). The
 *     bar owns each arrow key from its keydown to its keyup, each with its own position (a fresh press
 *     starts from the position shown, a repeat steps from its own key's position): ONE seek per
 *     owned key's keyup, to that key's position. Every repeat of an owned key stays on the bar, even
 *     with Shift pressed meanwhile; a press that starts with a modifier is the panel's shortcut.
 *
 * Events:
 *   volumio-command: { command: "seek", value, onOutcome } (seconds, integer) — the same event the
 *     panel handles for every control, so the seek goes through the adapter's tap path with its
 *     same-song guard. The panel calls onOutcome(outcome) with that seek's tap outcome (undefined
 *     when the adapter reports none, "failed" when the call threw).
 */
import { LitElement, html, css, nothing } from "lit";
import { formatTime } from "../utils/format-utils.js";

const KEY_STEP = 5;
const HOLD_MS = 13000; // adapter TAP_BUDGET_MS (8 s) + TAP_WAIT_MAX_MS (5 s)
// Tap outcomes after which the device's state shows the truth: the hold waits for it. Any other
// outcome (replaced, expired, dropped, not_delivered, refused, limited, unknown, ...) never ran.
const ANSWERED = new Set(["ok", "unchanged", "timeout", "stale"]);

class VolumioSeekBar extends LitElement {
  static get properties() {
    return {
      duration: { type: Number },
      position: { type: Number },
      positionUpdatedAt: { type: String, attribute: "position-updated-at" },
      playerState: { type: String, attribute: "player-state" },
      stale: { type: Boolean, reflect: true },
      trackKey: { type: String, attribute: "track-key" },
      collapse: { type: Boolean, reflect: true },
      stacked: { type: Boolean, reflect: true },
      _pos: { state: true },
      _drag: { state: true },
      _keys: { state: true },
    };
  }

  static get styles() {
    return css`
      :host {
        display: block;
        min-width: 0;
        user-select: none;
        -webkit-user-select: none;
        -webkit-tap-highlight-color: transparent;
      }
      :host([collapse]:not([active])) {
        display: none;
      }

      .row {
        display: flex;
        align-items: center;
        width: 100%;
        gap: 6px;
      }
      .row.inactive {
        visibility: hidden;
      }

      .time {
        font-size: 11px;
        color: var(--secondary-text-color);
        min-width: 36px;
        text-align: center;
        font-variant-numeric: tabular-nums;
      }

      /* The hit area is taller than the rail: a finger needs about 20 px or more. */
      .hit {
        flex: 1;
        min-width: 0;
        height: 20px;
        display: flex;
        align-items: center;
        cursor: pointer;
        touch-action: pan-y; /* a vertical swipe scrolls (pointercancel: nothing sent) */
        outline: none;
        position: relative;
      }
      :host([stale]) .hit {
        cursor: default;
      }

      .rail {
        position: relative;
        width: 100%;
        height: 4px;
        border-radius: 2px;
        background: var(--divider-color, rgba(255, 255, 255, 0.15));
        transition: height 0.1s;
      }
      .hit:hover .rail,
      .hit.dragging .rail {
        height: 6px;
      }

      .fill {
        height: 100%;
        background: var(--primary-color, #03a9f4);
        border-radius: 2px;
        position: relative;
      }

      .thumb {
        position: absolute;
        right: -6px;
        top: 50%;
        transform: translateY(-50%);
        width: 12px;
        height: 12px;
        border-radius: 50%;
        background: var(--primary-color, #03a9f4);
        opacity: 0;
        transition: opacity 0.1s, transform 0.1s;
      }
      .hit:hover .thumb,
      .hit:focus-visible .thumb,
      .hit.dragging .thumb {
        opacity: 1;
      }
      .hit.dragging .thumb {
        transform: translateY(-50%) scale(1.3);
      }
      .hit:focus-visible .rail {
        outline: 2px solid var(--primary-color, #03a9f4);
        outline-offset: 3px;
      }
      /* A touch screen has no hover: the thumb is always shown. */
      @media (hover: none) {
        .thumb {
          opacity: 1;
        }
      }

      /* ── Stacked: track on top, times under it (Now Playing) ── */
      :host([stacked]) .row {
        display: grid;
        grid-template-columns: 1fr 1fr;
        grid-template-areas:
          "track track"
          "cur dur";
        row-gap: 0;
        column-gap: 8px;
      }
      :host([stacked]) .hit {
        grid-area: track;
        height: var(--volumio-seek-hit, 44px);
        padding: 0 10px;
        box-sizing: border-box;
      }
      :host([stacked]) .rail {
        height: 6px;
        border-radius: 3px;
      }
      :host([stacked]) .hit:hover .rail,
      :host([stacked]) .hit.dragging .rail {
        height: 8px;
      }
      :host([stacked]) .fill {
        border-radius: 3px;
      }
      :host([stacked]) .thumb {
        right: -9px;
        width: 18px;
        height: 18px;
      }
      :host([stacked]) .time {
        font-size: 13px;
        min-width: 0;
        padding: 0 10px;
      }
      :host([stacked]) .time.cur {
        grid-area: cur;
        text-align: left;
      }
      :host([stacked]) .time.dur {
        grid-area: dur;
        text-align: right;
      }
    `;
  }

  constructor() {
    super();
    this.duration = 0;
    this.position = 0;
    this.positionUpdatedAt = "";
    this.playerState = "idle";
    this.stale = false;
    this.trackKey = "";
    this.collapse = false;
    this.stacked = false;
    this._pos = 0;
    this._drag = null; // { id, pos } while a pointer drag is under way
    // Arrow keys the bar owns (keydown to keyup), newest last: key -> { pos }; pos null once the
    // gesture was cancelled (the key's repeats are still the bar's, its keyup sends nothing).
    this._keys = new Map();
    this._held = null; // { pos, at }: the position last sought, shown until the device answers
    this._holdTimer = null;
    this._rafId = null;
  }

  connectedCallback() {
    super.connectedCallback();
    const tick = () => {
      if (!this._drag && this._keyPos === null && this._playingNow()) {
        const p = this._compute();
        if (p !== this._pos) this._pos = p;
      }
      this._rafId = requestAnimationFrame(tick);
    };
    this._rafId = requestAnimationFrame(tick);
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    if (this._rafId) cancelAnimationFrame(this._rafId);
    this._rafId = null;
    this._clearHold();
  }

  // ── State ──────────────────────────────────────────────────

  get _active() {
    return (this.playerState === "playing" || this.playerState === "paused") && Number.isFinite(this.duration) && this.duration > 0;
  }

  _playingNow() {
    return this.playerState === "playing" && this._active && !this.stale;
  }

  _maxSeek() {
    return Math.floor(this.duration || 0);
  }

  /** The newest owned key's position, or null when no key gesture is under way. */
  get _keyPos() {
    let pos = null;
    for (const k of this._keys.values()) if (k.pos !== null) pos = k.pos;
    return pos;
  }

  /** The position to show when no interaction is under way. */
  _compute() {
    const d = this.duration || 0;
    let base;
    let from = null;
    if (this._held) {
      base = this._held.pos;
      from = this._held.at;
    } else {
      base = this.position || 0;
      if (this.positionUpdatedAt) {
        const t = new Date(this.positionUpdatedAt).getTime();
        if (Number.isFinite(t)) from = t;
      }
    }
    // T70-W: frozen while stale; resumes from the fresh state.
    const p = this._playingNow() && from !== null ? base + (Date.now() - from) / 1000 : base;
    return d > 0 ? Math.max(0, Math.min(p, d)) : Math.max(0, p);
  }

  willUpdate(changed) {
    // Anything that makes the interaction under way meaningless ends it, unsent.
    if (
      (this._drag || this._keyPos !== null) &&
      ((changed.has("stale") && this.stale) ||
        (changed.has("trackKey") && changed.get("trackKey") !== undefined) ||
        (changed.has("duration") && changed.get("duration") !== undefined && changed.get("duration") !== this.duration) ||
        (changed.has("playerState") && !this._active))
    ) {
      this._cancel();
    }
    if (changed.has("trackKey") && changed.get("trackKey") !== undefined) this._clearHold();
    // The device answered (a new state) or the state went stale: show the real position.
    if (
      this._held &&
      (changed.has("position") || changed.has("positionUpdatedAt") || changed.has("duration") || changed.has("stale") || changed.has("playerState"))
    ) {
      this._clearHold();
    }
    if (!this._drag && this._keyPos === null) this._pos = this._compute();
    this.toggleAttribute("active", this._active);
  }

  // ── Pointer ────────────────────────────────────────────────

  _posFromX(clientX) {
    const rail = this.renderRoot.querySelector(".rail");
    const r = rail.getBoundingClientRect();
    const pct = r.width > 0 ? Math.max(0, Math.min(1, (clientX - r.left) / r.width)) : 0;
    return pct * this.duration;
  }

  _onPointerDown(e) {
    if (!this._active || this.stale || this._drag || this._keyPos !== null) return;
    if (!e.isPrimary || (e.pointerType === "mouse" && e.button !== 0)) return;
    e.preventDefault(); // no text selection, no focus-less mouse drag; focus is taken below
    this.renderRoot.querySelector(".hit").focus({ preventScroll: true });
    e.currentTarget.setPointerCapture(e.pointerId);
    this._clearHold();
    this._drag = { id: e.pointerId, pos: this._posFromX(e.clientX) };
  }

  _onPointerMove(e) {
    if (!this._drag || e.pointerId !== this._drag.id) return;
    this._drag = { id: e.pointerId, pos: this._posFromX(e.clientX) };
  }

  _onPointerUp(e) {
    if (!this._drag || e.pointerId !== this._drag.id) return;
    const pos = this._posFromX(e.clientX);
    this._drag = null;
    this._send(pos);
  }

  _onPointerCancel(e) {
    if (!this._drag || e.pointerId !== this._drag.id) return;
    this._cancel();
  }

  /** The pointer was taken away without up / cancel (capture released, element removed). */
  _onLostCapture(e) {
    if (!this._drag || e.pointerId !== this._drag.id) return;
    this._cancel();
  }

  // ── Keyboard ───────────────────────────────────────────────

  _onKeyDown(e) {
    if (e.key === "Escape" && (this._drag || this._keyPos !== null)) {
      e.preventDefault();
      e.stopPropagation();
      this._cancel();
      return;
    }
    const step = e.key === "ArrowRight" || e.key === "ArrowUp" ? KEY_STEP : e.key === "ArrowLeft" || e.key === "ArrowDown" ? -KEY_STEP : 0;
    if (!step) return;
    const owned = e.repeat ? this._keys.get(e.key) : undefined;
    // A press that starts with a modifier is the panel's shortcut; a key the bar owns stays the
    // bar's until its keyup, whatever else is pressed meanwhile (Shift mid-hold is not Next / Prev).
    if (!owned && (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey)) return;
    e.preventDefault();
    e.stopPropagation(); // the panel's window shortcuts must not act on the same key
    // A key held since before the bar had focus, or whose gesture was cancelled, does not (re-)arm.
    if (e.repeat && (!owned || owned.pos === null)) return;
    let pos = null; // a fresh press while the bar is inert is still owned, dead
    if (this._active && !this.stale && !this._drag) {
      // A repeat steps from its own key's position; a fresh press from the position shown.
      const shown = this._keyPos;
      if (shown === null) this._clearHold();
      const base = owned ? owned.pos : shown ?? Math.floor(this._pos);
      pos = Math.max(0, Math.min(this._maxSeek(), base + step));
    }
    const keys = new Map(this._keys);
    keys.delete(e.key); // re-inserted last: the newest key's position is the one shown
    keys.set(e.key, { pos });
    this._keys = keys;
  }

  _onKeyUp(e) {
    const k = this._keys.get(e.key);
    if (!k) return;
    const keys = new Map(this._keys);
    keys.delete(e.key);
    this._keys = keys;
    if (k.pos !== null) this._send(k.pos);
  }

  _onBlur() {
    // The keyups would go elsewhere: the bar lets go of every key, unsent.
    if (!this._keys.size) return;
    this._keys = new Map();
    this._pos = this._compute();
  }

  // ── Send / cancel ──────────────────────────────────────────

  _send(pos) {
    const value = Math.max(0, Math.min(this._maxSeek(), Math.floor(pos)));
    const held = { pos: value, at: Date.now() };
    this._held = held;
    this._pos = this._compute();
    clearTimeout(this._holdTimer);
    this._holdTimer = setTimeout(() => {
      this._holdTimer = null;
      this._held = null;
      this._pos = this._compute();
    }, HOLD_MS);
    this.dispatchEvent(new CustomEvent("volumio-command", {
      detail: { command: "seek", value, onOutcome: (outcome) => this._onSeekOutcome(held, outcome) },
      bubbles: true, composed: true,
    }));
  }

  /** A seek that never ran (dropped, failed) ends its own hold only; a later seek's hold stays. */
  _onSeekOutcome(held, outcome) {
    if (this._held !== held || outcome === undefined || ANSWERED.has(outcome)) return;
    this._clearHold();
    if (!this._drag && this._keyPos === null) this._pos = this._compute();
  }

  _cancel() {
    this._drag = null;
    // Cancelled keys stay owned (dead) until their keyup: their repeats do not reach the panel.
    if (this._keyPos !== null) this._keys = new Map([...this._keys.keys()].map((k) => [k, { pos: null }]));
    this._pos = this._compute();
  }

  _clearHold() {
    this._held = null;
    clearTimeout(this._holdTimer);
    this._holdTimer = null;
  }

  // ── Render ─────────────────────────────────────────────────

  render() {
    const active = this._active;
    if (!active && this.collapse) return nothing;
    const d = this.duration || 0;
    const keyPos = this._keyPos;
    const shown = this._drag ? this._drag.pos : keyPos !== null ? keyPos : this._pos;
    const now = Math.max(0, Math.min(d, shown));
    const pct = d > 0 ? Math.min(100, (now / d) * 100) : 0;
    const text = `${formatTime(now)} of ${formatTime(d)}`;
    return html`
      <div class="row ${active ? "" : "inactive"}">
        <span class="time cur">${formatTime(now)}</span>
        <div
          class="hit ${this._drag ? "dragging" : ""}"
          role="slider"
          tabindex="${active && !this.stale ? "0" : "-1"}"
          aria-label="Seek"
          aria-orientation="horizontal"
          aria-valuemin="0"
          aria-valuemax="${this._maxSeek()}"
          aria-valuenow="${Math.floor(now)}"
          aria-valuetext="${text}"
          aria-disabled="${this.stale || !active ? "true" : "false"}"
          @pointerdown=${this._onPointerDown}
          @pointermove=${this._onPointerMove}
          @pointerup=${this._onPointerUp}
          @pointercancel=${this._onPointerCancel}
          @lostpointercapture=${this._onLostCapture}
          @contextmenu=${(e) => e.preventDefault()}
          @keydown=${this._onKeyDown}
          @keyup=${this._onKeyUp}
          @blur=${this._onBlur}
        >
          <div class="rail">
            <div class="fill" style="width: ${pct}%"><div class="thumb"></div></div>
          </div>
        </div>
        <span class="time dur">${formatTime(d)}</span>
      </div>
    `;
  }
}

customElements.define("volumio-seek-bar", VolumioSeekBar);
