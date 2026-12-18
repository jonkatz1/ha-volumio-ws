/**
 * Pairing-code draft (T70 round 2 #9, round 3 A) — pure, no Lit.
 *
 * The plugin's POST /api/pair accepts an optional `origin`: the API origin the user was shown.
 * If the device has been pointed at another LitGUI server since, it answers 409 "stale" instead of
 * tagging the code for the new server. A code belongs to the server that issued it, so:
 *   - the origin is captured when code ENTRY starts (empty -> non-empty) and never changes for the
 *     life of the draft (submit does not re-tag it);
 *   - when a different origin is confirmed, or the plugin answers "stale", the draft is cleared and a new
 *     code must be entered (it has to come from the new server's dashboard).
 */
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
   * origin and is submitted without one. Returns true when the draft was cleared.
   */
  observe(status) {
    const shown = PairDraft.originOf(status);
    if (!this.code.trim() || shown === undefined || this.origin === undefined || shown === this.origin) return false;
    this.clear();
    return true;
  }

  /** The /api/pair submission ({ code, origin }); the draft keeps its origin. */
  submit() {
    return { code: this.code, origin: this.origin };
  }
}
