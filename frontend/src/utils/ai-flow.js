/**
 * T73 P1: the AI sheet's session logic (no Lit, no DOM: tested under node).
 *
 * Talks to the device-host Worker's POST /__litgui/ai through `request(body)` (CloudAdapter
 * #aiRequest), which resolves {status, body} or rejects on a network failure. The Worker
 * forwards to the LitGUI plugin's litgui-ai endpoint (T73-DESIGN.md §3.1, §22.14):
 *   status -> {enabled, reason, consent, uncertain, job, radio:{on, current}, gens}
 *   build {prompt, count, seed?, expect:{epoch, jobSeq, consentGen, historyGen}}
 *   place {jobId, jobToken, choice, stateToken, expect?:{epoch, rev}}  (expect only for Play now)
 *   cancel {jobId, jobToken}; consent {version, expect} / {withdraw, clear?, expect};
 *   clearHistory {expect}
 * Refusals: {error: code} with the Worker's status; stale_gen carries gens.
 *
 * Rules carried here:
 *  - every generation-fenced op sends the gens of the latest status read (§22.14);
 *  - ai_uncertain -> "Couldn't confirm this change was saved. Checking…", re-read status until
 *    uncertain is false, then decide from gens whether the op applied. A build never counts as
 *    started from jobSeq alone (gate G3): the UI shows no success, never polls for a job that
 *    status doesn't show, and offers a retry from fresh status;
 *  - after stale_gen the unambiguous ops (withdraw, clearHistory) re-read status once and re-send;
 *  - Play now is offered only when PLAY_NOW_ENABLED (build checks B-2 + B-16; default off).
 */

export const PLAY_NOW_ENABLED = false;
export const CONSENT_VERSION = 1;
export const PROMPT_MAX = 200;
export const LENGTHS = [10, 25, 50];
export const DEFAULT_LENGTH = 25;
export const POLL_MS = 1500;

/** Disclosure v1 (§11.6), shown once per pairing before anything runs. */
export const DISCLOSURE_MODEL = { name: "Llama 3.3 70B", url: "https://developers.cloudflare.com/workers-ai/models/llama-3.3-70b-instruct-fp8-fast/" };
export const DISCLOSURE = [
  {
    title: "What AI playlists send, and to whom.",
    text: "To build a playlist, this player sends to LitGUI's AI service (Cloudflare Workers, operated for LitGUI) and Cloudflare Workers AI: your request text; if you choose \"Use current track\", that track's title, artist and album; and for each candidate track its title, artist, album, year and length. With AI Radio on, each candidate also carries a mark saying whether you recently liked or skipped that artist; the titles of what you played are not sent.",
  },
  {
    title: "",
    text: "Search words written by the AI from your request — and from your starting track, if you chose one — are sent by this player to your music services (such as Qobuz and Tidal) under your account. File names, folder paths and track links stay on this player.",
  },
  {
    title: "What is kept.",
    text: "LitGUI keeps, for 35 days, how much AI this player used each day (no text). Cloudflare states that Workers AI does not keep your requests for the model we use, {model}. This player keeps a list of recent AI Radio tracks, your liked/skipped artists from the last 7 days and your last radio request, so it can avoid repeats; \"Clear AI history\" deletes them. Re-pairing this player deletes them too.",
  },
];

export const PHASE_COPY = {
  planning: "Planning…",
  searching: "Searching your library, Qobuz and Tidal…",
  choosing: "Choosing tracks…",
};

export const COPY = {
  checking: "Couldn't confirm this change was saved. Checking…",
  notApplied: "That change wasn't saved. Try again.",
  buildUnconfirmed: "Couldn't confirm the playlist started. Try again.",
  queueChanged: "Your queue changed. Review and choose again.",
  gone: "This playlist is no longer available. Build it again.",
  stale: "Something changed on this player. Check and try again.",
  cleared: "AI history cleared.",
  off: "AI is off on this player.",
  unavailableHere: "AI playlists aren't available on this player right now.",
  lanCard: "AI playlists and AI Radio are available in the LitGUI cloud player.",
};

const ERROR_COPY = {
  busy: "An AI playlist is already being built.",
  ai_busy: "An AI playlist is already being built.",
  not_enough_matches: "Couldn't find enough matching tracks in your library and services. Try a broader prompt.",
  seed_changed: "The starting track changed. Check it and try again.",
  plugin_outdated: "Update the LitGUI plugin to use AI playlists.",
  payment_grace: "Update your payment method to keep using AI",
  subscription_required: "AI playlists need an active LitGUI Cloud subscription",
  device_limit: "AI playlists need an active LitGUI Cloud subscription",
  unavailable: "AI playlists are temporarily unavailable.",
  ai_global_cap: "AI playlists are temporarily unavailable.",
  ai_daily_cap: "Today's AI allowance for this player is used up. It resets at 00:00 UTC.",
  ai_plan_cap: "Today's AI playlist limit is reached. It resets at 00:00 UTC.",
  ai_rate: "Too many AI requests. Try again in a minute.",
  auth: "AI stopped: this player is no longer linked to your account",
  ai_not_ready: COPY.unavailableHere,
  ai_uncertain: COPY.checking,
  job_not_found: COPY.gone,
  state_changed: COPY.queueChanged,
};
const NETWORK_COPY = "Couldn't reach LitGUI. Try again in a moment.";

/** The user-facing line for an error code (network, 5xx and unknown codes -> the network copy). */
export function errorCopy(code) {
  return ERROR_COPY[code] || NETWORK_COPY;
}

const LIVE = new Set(["planning", "searching", "choosing"]);

export function buildFields({ prompt, count, seedMarker }, gens) {
  const f = {
    prompt: String(prompt).trim().slice(0, PROMPT_MAX),
    count,
    expect: { epoch: gens.epoch, jobSeq: gens.jobSeq, consentGen: gens.consentGen, historyGen: gens.historyGen },
  };
  if (seedMarker) f.seed = { marker: seedMarker };
  return f;
}

/** Did the uncertain op apply? Decided from the gens of a settled status (§22.14). */
export function uncertainApplied(op, expect, gens) {
  if (!gens || !expect || gens.epoch !== expect.epoch) return false;
  switch (op) {
    case "consent":
    case "withdraw":
      return gens.consentGen === expect.consentGen + 1;
    case "clearHistory":
      return gens.historyGen === expect.historyGen + 1;
    default:
      return false; // build: jobSeq alone never means "started" (G3)
  }
}

/**
 * One AI sheet. `request(body)` -> Promise<{status, body}>; `setTimer(fn, ms)` / `clearTimer`;
 * `onChange()` after every state change. State:
 *   view: loading | unavailable | disclosure | form | progress | ready | checking
 *   status (last good), job (the live job this sheet knows: {id, token}), message, busy
 */
export class AiSession {
  constructor({ request, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (t) => clearTimeout(t), onChange = () => {} }) {
    this.request = request;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.onChange = onChange;
    this.view = "loading";
    this.status = null;
    this.job = null;
    this.message = "";
    this.added = 0;
    this.busy = false;
    this.pending = null; // {op, expect} while checking an uncertain op
    this.timer = null;
    this.closed = false;
  }

  _set(patch) {
    Object.assign(this, patch);
    this.onChange();
  }

  /** {ok, data} | {error, status, gens?}; a network failure -> error "network". */
  async _call(body) {
    let r;
    try {
      r = await this.request(body);
    } catch (e) {
      return { error: "network", status: 0 };
    }
    const b = r && r.body && typeof r.body === "object" ? r.body : {};
    if (r.status === 200) return { ok: true, data: b };
    return { error: typeof b.error === "string" ? b.error : "network", status: r.status, gens: b.gens };
  }

  /** A call that retries once on replay_horizon (§22.1: the client retries with a fresh request). */
  async _send(body) {
    let r = await this._call(body);
    if (r.error === "replay_horizon") r = await this._call(body);
    return r;
  }

  open() {
    this.closed = false;
    return this.refresh();
  }

  close() {
    this.closed = true;
    this._stopPoll();
  }

  _stopPoll() {
    if (this.timer) this.clearTimer(this.timer);
    this.timer = null;
  }

  _poll() {
    this._stopPoll();
    if (this.closed) return;
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.refresh();
    }, POLL_MS);
  }

  /** Read status and derive the view. */
  async refresh() {
    const r = await this._send({ op: "status" });
    if (this.closed) return;
    if (!r.ok) {
      this._stopPoll();
      if (this.view === "checking") return this._poll(); // keep checking through a blip
      this._set({ view: "unavailable", message: r.error === "ai_not_ready" ? COPY.unavailableHere : errorCopy(r.error) });
      return;
    }
    const s = r.data;
    this.status = s;
    if (s.uncertain) {
      this._set({ view: "checking", message: COPY.checking });
      return this._poll();
    }
    if (this.view === "checking" && this.pending) return this._settleUncertain(s);
    this._fromStatus(s);
  }

  _fromStatus(s, message) {
    const j = s.job;
    const mine = j && this.job && j.id === this.job.id;
    if (!s.consent) {
      this._stopPoll();
      this._set({ view: "disclosure", message: message ?? "" });
      return;
    }
    if (j && LIVE.has(j.phase)) {
      // a live job (this sheet's, or another tab's: status carries its token)
      this.job = { id: j.id, token: j.token };
      this._set({ view: "progress", message: PHASE_COPY[j.phase] || "" });
      return this._poll();
    }
    this._stopPoll();
    if (j && j.phase === "ready" && j.ready) {
      this.job = { id: j.id, token: j.token };
      this._set({ view: "ready", message: message ?? "" });
      return;
    }
    if (mine && j.phase === "failed") {
      this.job = null;
      this._set({ view: "form", message: errorCopy(j.error) });
      return;
    }
    if (mine && j.phase === "placed") {
      this.job = null;
      this._set({ view: "form", message: `Added ${j.added} tracks to the queue.` });
      return;
    }
    this.job = null;
    this._set({ view: "form", message: message ?? "" });
  }

  _settleUncertain(s) {
    const { op, expect } = this.pending;
    this.pending = null;
    const applied = uncertainApplied(op, expect, s.gens);
    let msg;
    if (op === "build") msg = COPY.buildUnconfirmed;
    else if (!applied) msg = COPY.notApplied;
    else if (op === "clearHistory") msg = COPY.cleared;
    else if (op === "withdraw") msg = COPY.off;
    else msg = "";
    this._fromStatus(s, msg);
  }

  _uncertain(op, expect) {
    this.pending = { op, expect };
    this.job = null;
    this._set({ view: "checking", message: COPY.checking });
    this._poll();
  }

  /** Common refusal handling; returns true when handled. */
  async _refused(r, op, expect) {
    if (r.error === "ai_uncertain") {
      this._uncertain(op, expect);
      return true;
    }
    if (r.error === "consent_required") {
      await this.refresh();
      return true;
    }
    return false;
  }

  async _fresh() {
    const r = await this._send({ op: "status" });
    if (r.ok) this.status = r.data;
    return r;
  }

  /** Disclosure: Continue. */
  async accept() {
    if (this.busy) return;
    this._set({ busy: true, message: "" });
    try {
      const f = await this._fresh();
      if (!f.ok) return this._set({ view: "unavailable", message: errorCopy(f.error) });
      const g = f.data.gens;
      const expect = { epoch: g.epoch, consentGen: g.consentGen };
      const r = await this._send({ op: "consent", version: CONSENT_VERSION, expect });
      if (r.ok) return this.refresh();
      if (await this._refused(r, "consent", expect)) return;
      if (r.error === "stale_gen") return this.refresh();
      this._set({ message: errorCopy(r.error) });
    } finally {
      this._set({ busy: false });
    }
  }

  /** Build {prompt, count, useSeed}. */
  async build({ prompt, count, useSeed }) {
    if (this.busy) return;
    this._set({ busy: true, message: "" });
    try {
      const f = await this._fresh();
      if (!f.ok) return this._set({ message: errorCopy(f.error) });
      const s = f.data;
      if (s.uncertain) {
        // mutations are blocked until the device confirms its last write: this build was not sent
        this._uncertain("build", null);
        return;
      }
      const seedMarker = useSeed && s.radio && s.radio.current ? s.radio.current.marker : null;
      if (useSeed && !seedMarker) return this._set({ message: errorCopy("seed_changed") });
      const fields = buildFields({ prompt, count, seedMarker }, s.gens);
      const r = await this._send({ op: "build", ...fields });
      if (r.ok) {
        const j = r.data.job;
        this.job = { id: j.id, token: j.token };
        if (j.phase === "failed") return this._set({ view: "form", message: errorCopy(j.error) });
        this._set({ view: "progress", message: PHASE_COPY[j.phase] || PHASE_COPY.planning });
        return this._poll();
      }
      if (await this._refused(r, "build", fields.expect)) return;
      if (r.error === "stale_gen") {
        await this.refresh();
        return this._set({ message: COPY.stale });
      }
      this._set({ message: errorCopy(r.error) });
    } finally {
      this._set({ busy: false });
    }
  }

  /** Ready card: choice append | playnow | discard. */
  async place(choice) {
    if (this.busy || !this.job || !this.status || !this.status.job || !this.status.job.ready) return;
    if (choice === "playnow" && !PLAY_NOW_ENABLED) return;
    this._set({ busy: true, message: "" });
    try {
      const ready = this.status.job.ready;
      const body = { op: "place", jobId: this.job.id, jobToken: this.job.token, choice, stateToken: ready.stateToken };
      if (choice === "playnow") body.expect = { epoch: this.status.gens.epoch, rev: ready.rev };
      const r = await this._send(body);
      if (r.ok) {
        const j = r.data.job;
        this.job = null;
        this._stopPoll();
        return this._set({ view: "form", message: choice === "discard" ? "" : `Added ${j.added} tracks to the queue.` });
      }
      if (r.error === "state_changed") {
        await this.refresh();
        return this._set({ message: COPY.queueChanged });
      }
      if (r.error === "already_placed") return this.refresh();
      if (r.error === "job_not_found") {
        this.job = null;
        await this.refresh();
        return this._set({ view: "form", message: COPY.gone });
      }
      if (await this._refused(r, "place", null)) return;
      this._set({ message: errorCopy(r.error) });
    } finally {
      this._set({ busy: false });
    }
  }

  async cancel() {
    if (!this.job) return;
    const r = await this._send({ op: "cancel", jobId: this.job.id, jobToken: this.job.token });
    this.job = null;
    if (r.ok || r.error === "job_not_found") return this.refresh();
    this._set({ message: errorCopy(r.error) });
  }

  /** The unambiguous ops: after stale_gen, re-read status once and re-send (§22.14). */
  async _unambiguous(op, mk) {
    if (this.busy) return;
    this._set({ busy: true, message: "" });
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const f = await this._fresh();
        if (!f.ok) return this._set({ message: errorCopy(f.error) });
        const body = mk(f.data.gens);
        const r = await this._send(body);
        if (r.ok) {
          this.job = null;
          await this.refresh();
          return this._set({ message: op === "clearHistory" ? COPY.cleared : COPY.off });
        }
        if (r.error === "stale_gen") continue;
        if (await this._refused(r, op, body.expect)) return;
        return this._set({ message: errorCopy(r.error) });
      }
      this._set({ message: COPY.stale });
    } finally {
      this._set({ busy: false });
    }
  }

  clearHistory() {
    return this._unambiguous("clearHistory", (g) => ({ op: "clearHistory", expect: { epoch: g.epoch, historyGen: g.historyGen } }));
  }

  /** "Stop using AI on this player" (clear: "…and clear AI history"). */
  withdraw(clear = false) {
    return this._unambiguous("withdraw", (g) => {
      const expect = { epoch: g.epoch, consentGen: g.consentGen, radioGen: g.radioGen };
      if (clear) expect.historyGen = g.historyGen;
      return clear ? { op: "consent", withdraw: true, clear: true, expect } : { op: "consent", withdraw: true, expect };
    });
  }
}
