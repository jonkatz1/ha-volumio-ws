/**
 * Pairing-code draft (T70 round 2 #9) — pure, no Lit.
 *
 * The plugin's POST /api/pair accepts an optional `origin`: the API origin the user was shown.
 * If the device has been pointed at another LitGUI server since, it answers 409 "stale" instead of
 * tagging the code for the new server. So the origin is captured when code ENTRY starts (the
 * empty -> non-empty transition), not read at submit time from a status poll that may already
 * show the new server. After a submit the draft re-bases on the status then on screen, so a retry
 * after "stale" is made against what the user now sees.
 */
export class PairDraft {
  constructor() {
    this.code = "";
    this.origin = undefined;
  }

  static originOf(status) {
    return status && typeof status.origin === "string" ? status.origin : undefined;
  }

  /** Text field changed; `status` is the /api/cloud snapshot currently shown. */
  input(value, status) {
    const wasEmpty = !this.code.trim();
    this.code = value;
    if (!this.code.trim()) this.origin = undefined;
    else if (wasEmpty) this.origin = PairDraft.originOf(status);
  }

  /** The /api/pair submission ({ code, origin? }); re-bases the draft on `status` afterwards. */
  submit(status) {
    const out = { code: this.code, origin: this.origin };
    this.origin = PairDraft.originOf(status);
    return out;
  }
}
