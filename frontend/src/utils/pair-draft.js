/**
 * Pairing-code draft (T70 round 2 #9, round 3 A) — pure, no Lit.
 *
 * The plugin's POST /api/pair accepts an optional `origin`: the API origin the user was shown.
 * If the device has been pointed at another LitGUI server since, it answers 409 "stale" instead of
 * tagging the code for the new server. A code belongs to the server that issued it, so:
 *   - the origin is captured when code ENTRY starts (empty -> non-empty) and never changes for the
 *     life of the draft (submit does not re-tag it);
 *   - when a different origin is confirmed, or the plugin answers "stale", the draft is cleared and a new
 *     code must be entered (it has to come from the new server's dashboard);
 *   - round 5: a draft begun while NO origin was shown is never submitted as is and never silently
 *     takes the latest origin. Its text is kept; once a status names a server, the user must confirm
 *     the code for that named server (confirm()) before it can be submitted.
 */
/** The server a confirmation button names: the origin's host (e.g. "litgui.com"). */
export function pairServerName(origin) {
  try {
    return new URL(origin).host;
  } catch {
    return String(origin);
  }
}

export class PairDraft {
  constructor() {
    this.code = "";
    this.origin = undefined;
  }

  static originOf(status) {
    return status && typeof status.origin === "string" ? status.origin : undefined;
  }

  clear() {
    this.code = "";
    this.origin = undefined;
  }

  /** Text field changed; `status` is the /api/cloud snapshot currently shown. */
  input(value, status) {
    const wasEmpty = !this.code.trim();
    this.code = value;
    if (!this.code.trim()) this.origin = undefined;
    else if (wasEmpty) this.origin = PairDraft.originOf(status);
  }

  /**
   * A new status snapshot arrived. A non-empty draft is cleared only when a DIFFERENT origin is
   * confirmed: the snapshot carries an origin and the draft was entered under another one. A
   * snapshot without an origin (the adapter's fallback for a failed poll, an older plugin) proves
   * nothing and keeps the draft (round 4). A draft entered while no origin was shown keeps no
   * origin until the user confirms a named server (round 5). Returns true when the draft was cleared.
   */
  observe(status) {
    const shown = PairDraft.originOf(status);
    if (!this.code.trim() || shown === undefined || this.origin === undefined || shown === this.origin) return false;
    this.clear();
    return true;
  }

  /** The draft has text but no server: a status now names one, and the user must confirm it. */
  needsConfirmation(status) {
    return !!this.code.trim() && this.origin === undefined && PairDraft.originOf(status) !== undefined;
  }

  /** The user confirmed the code for the server `status` names (an explicit action, never a poll). */
  confirm(status) {
    if (this.needsConfirmation(status)) this.origin = PairDraft.originOf(status);
  }

  canSubmit() {
    return !!this.code.trim() && this.origin !== undefined;
  }

  /** The /api/pair submission ({ code, origin }), or null while the draft names no server. */
  submit() {
    return this.canSubmit() ? { code: this.code, origin: this.origin } : null;
  }
}
