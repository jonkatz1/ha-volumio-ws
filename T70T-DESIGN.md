# T70-T design — player taps as one HTTPS request (cloud through the Worker, and LAN)

Status: **APPROVED and BUILT; round 5 (§12, Jon ruling T12+ 2026-12-19) moves the tap check onto the device.** Jon approved T1–T11 exactly as recommended (ruling 2026-12-18, QUICKREF "Jon rulings 2026-12-18 (leans, do J1-J4)"). Built as written; the differences are listed in §11 (build deltas).
Branches: ha-volumio-ws `feat/T70T-https-taps` (from `feat/T70W-wake-refresh` @ `7f060a4`); litgui-site `feat/T70T-https-taps` (from E `5795e12` + the two T70-L `shell-src` files from `72edfe7`, commit `c0c9f80`; cloud bundle sha256 `4d8715e4…` = what preview serves).
Tags: **[V]** verified by reading code or by running against `.26` in this session; **[I]** inference, not verified; **[U]** unverified, must be proven by a named test.

Ruled and not reopened: taps go as one HTTPS request and the WebSocket stays for state (pushState, queue, browse); every new device path goes through the Worker with the pin 3 `Origin` check and the `__Host-lgd` session/ownership check (one D1 query), pin 1 headers, explicit allowlist (everything else 404); Worker 401 = sign-in round trip, 503 = retry; locked device-auth semantics unchanged; **no tap is ever sent twice; a tap that cannot be delivered is dropped and the UI shows the real state, never a guess.**

---

## 0. Decisions for Jon (each with recommendation and tradeoff)

| # | Item | Recommendation | Tradeoff |
|---|------|----------------|----------|
| **T1** | Cloud route | A **Worker-owned `POST /__litgui/cmd`** with a JSON body `{cmd, value?}`. The Worker checks it and builds the device request itself: `GET /api/v1/commands/?cmd=…`, Volumio's stock REST command API (every Volumio has it; no plugin change). | New Worker code and one allowlist entry. Rejected: (b) forwarding the device path as is: the device path is GET-only [V], a same-origin GET carries no `Origin`, so pin 3 can't apply, and the client's query string would reach the device. (c) A LitGUI `pluginEndpoint` command: needs a plugin release (T59), and taps stop working whenever the plugin isn't running. |
| **T2** | LAN route | **Directly to Volumio**: `GET http://{host}:3000/api/v1/commands/?cmd=…` from the LAN page. This is the same origin the LAN page already uses for its socket and `pluginEndpoint`. Volumio answers with `Access-Control-Allow-Origin: *` [V], so the `:7777` page can read the response. No `plugin/index.js` change. | Volumio's REST API is unauthenticated GET on the LAN. Any page in any browser on the LAN can already fire it (`<img src>` is enough), and that is a stock Volumio exposure LitGUI doesn't change. Rejected: a `:7777` proxy route. It adds plugin code and a plugin release, and buys no security because `:3000` stays open. |
| **T3** | Command set (explicit allowlist) | **`play`, `pause`, `next`, `prev`, `seek`, `volume`, `mute`, `unmute`, `random`, `repeat`**: exactly what the panel sends through `_command` today [V]. Excluded: `stop`, `toggle`, `clearQueue`, `playplaylist`, `play` with `N`, the airplay/usb commands. Queue, browse, favourites and play-from-queue stay on the WebSocket. | Phase 9 headset buttons may want `toggle`; add it then (one table row). |
| **T4** | Play/pause | **Settled at tap time from the shown state into an explicit `play` or `pause`** (today's `playPause()`). | Explicit commands are idempotent, and they do what the icon showed. With a stale display, a tap can be a no-op (pause when the device is already paused). The fresh state then shows the truth and the next tap works. `toggle` would instead do the opposite of what the user saw. |
| **T5** | Delivery | **Exactly one request per tap; nothing resends it** (not the adapter, the shell or the Worker), whatever the outcome (503, 502, 504, timeout, network error). **One tap in flight per page.** Taps that arrive meanwhile wait in order. A waiting tap is replaced by a newer one of the same absolute kind: volume (`volume`/`mute`/`unmute`), seek, play/pause, random, repeat. `next`/`prev` are never merged. A tap that has waited > 5 s is dropped. | Strict order (no reordered pause→play). On a slow link a double Next takes about 2 × RTT instead of about 1 × RTT. A user who taps faster than the device answers loses intermediate volume steps, never the last one. |
| **T6** | What the UI shows | **No optimistic state**: the shown state changes only by pushState, as today. The tap's own outcome drives feedback only. If it failed, a toast appears, the volume thumb returns to the shown value, and fresh state is requested. Copy: not delivered → "Couldn't reach your player."; outcome unknown → "Your player didn't answer. Check what's playing." | The response is the per-tap feedback. State still waits for pushState, which after a wake comes within the existing ≈ 2 s verification. Optimistic display was rejected: Volumio answers "Success" even when the command failed inside [V], and a pause on webradio becomes a stop [V], so a local guess can be wrong. |
| **T7** | State during a reconnect | Today a socket close blanks the player to "unavailable", and the panel then refuses every tap (`volumio-panel.js:3445`). **Keep the last real state, marked "Updating…", while the adapter reconnects.** Switch to "unavailable" only when the adapter reports connection trouble: first connect failed, two reconnects failed in a row, or 4401/4503 (the existing `_reportTrouble` signal). | Taps work during a reconnect, which is the brief's main gap. If the device is really down, a tap fails with a toast within the timeout, and the shell's "Device offline" card follows on trouble. The shown state is labelled as unverified, never presented as current. |
| **T8** | A Worker 503 on a tap (D1 blip) | **Dropped, with a toast.** No automatic tap retry, although a 503 is decided before forwarding (never delivered). "503 = retry" stays the session layer's meaning: the shell's banner and session re-check. | A D1 blip costs a tap, and the user taps again. The alternative is one retry after `Retry-After: 5`, which is safe for at-most-once but fires a tap 5 s late, which surprises more. **This interprets a ruled item; Jon confirms.** |
| **T9** | Abuse limit | **Workers Rate Limiting binding** (`ratelimits`, no D1), keyed **per device lane** `dev:{id}` and charged **after** auth: **30 taps per 10 s per device** → 429 + `Retry-After: 10`. This needs one new binding per env in `wrangler.toml` (a Cloudflare binding change). | Counts are per Cloudflare location and approximate. The hot path stays at one D1 query. Rejected: a D1 lane (a second query plus a write per tap). The alternative is no limit: the route adds no capability the WebSocket lacks, and the WebSocket has no limit. |
| **T10** | Seek while "Updating…" | **The seek bar doesn't send while the state is stale** (it may be the wrong track). Every other tap goes at once. | Seek is the only tap whose meaning depends on which track is playing. It is blocked only for the about 2 s "Updating…" window. Today's held seek was dropped on a track change for the same reason. |
| **T11** | Phase 9 seam (record, don't build) | The tap route's auth is one function: cookie + exact `Origin` today. Phase 9 adds an `Authorization: Bearer <device-scoped token>` branch (option B). Requests that carry no ambient credential are exempt from the `Origin` check (CSRF needs a cookie). The wire body is identical. | Nothing to build now. Recording it keeps native controls on the same route and allowlist instead of a second command path. |

Not for Jon (inside scope, built as stated): removal of held taps; the P2 fix (§5.4); the P3 wording (§5.5); the Worker check order and status codes (§2–§3).

Cross-task: **T71** rebases onto T70-T's `worker.js` (new route + binding; QUICKREF already notes it). The **T70-W `T70-DESIGN.md` §8.3** text lives on litgui-site `feat/T70W-wake-refresh` (`72edfe7`), not on E (`5795e12`; merge-base `7f83ee0`). E's and T70-W's `T70-DESIGN.md` have diverged, and whoever merges them for T59 combines §8.3 with §15–16. T70-T's pointer (§17 on this branch) refers to §8.3 by name.

---

## 1. Facts established (Step 0)

1. **Volumio REST command API [V]** (`.26`, `/volumio/app/plugins/user_interface/rest_api/{index,playback}.js`, read over SSH).
   - `GET /api/v1/commands/?cmd=<c>[&param]`. The router is mounted recursively (`api.use('/api', api)`, `api.use('/v1', api)`), so `/api/commands`, `/api/v1/v1/commands` etc. reach the same handler. The Worker builds the exact path itself.
   - Commands: `play` (optional `N` = queue index), `toggle`, `stop`, `pause`, `clearQueue`, `prev`, `next`, `volume` (`volume` = integer, `plus`, `minus`, `mute`, `unmute`, `toggle`), `playplaylist` (`name`), `seek` (`position` = integer seconds, `plus`, `minus`), `repeat` (`value` = `true`/`false`, absent = toggle), `random` (same), and `startAirplayPlayback`, `stopAirplayPlayback`, `airplayActive`, `airplayInactive`, `usbAudioAttach`, `usbAudioDetach`.
   - Values are `parseInt`ed with no validation: `volume=abc` reaches ALSA as `NaN` [V, see 6].
2. **Response [V].** `200 application/json; charset=utf-8`.
   - The handler answers in `.done()` after the command router's promise settles: `{"time":<ms>,"response":"<cmd> Success"}`.
   - A command whose promise **rejects** is logged by `pushError` and still answers "Success" (`.fail(pushError).done(…)`).
   - An unknown or empty `cmd` answers `200 {"Error":"command not recognized"}`; an exception answers `200 {"Error":"Failed to execute command"}`.
   - `play` with `N` has no `.fail`; a rejection there leaves the request unanswered [V by reading; not exercised].
   - So: 200 + "Success" = **Volumio processed the request**, not "it had the effect".
3. **REST and WebSocket do the same thing [V].** The socket handlers (`websocket/index.js:176-311`) and the REST handlers call the same `commandRouter` functions: `volumioPlay`, `volumioPause`, `volumioNext`, `volumioPrevious`, `volumioSeek`, `volumiosetvolume`, `volumioRandom`, `volumioRepeat`. The differences:
   - REST answers per request; the socket has no ack or id.
   - REST `repeat` always passes `repeatSingle=false`. The adapter never sends `repeatSingle` either, so nothing changes.
   - REST logs `Client requests Volumio <cmd>` to the journal for every command (`logStart`). The socket logs only `CoreCommandRouter::…`, which gives the phone test an exact per-tap count (§8.4).
4. **Idempotency [V by reading `statemachine.js`].**
   - `pause` acts only from `play` (webradio: `play`→`stop`).
   - `play` acts only from `stop` or `pause`; while playing it is a no-op, apart from `unSetVolatile()`, which the socket path does too.
   - Absolute `volume`/`seek`/`random=<v>`/`repeat=<v>` and `mute`/`unmute` are idempotent. **`next`, `prev` and `toggle` are not.**
5. **Live pair (the one allowed state change, logged in `C:\dev\t70t-evidence\playpause-log.txt`) [V].** A read-only EIO3 socket listened while `.26` played "All Of You":
   - `cmd=pause` → 200 "pause Success" in **7.1 ms**; one pushState `pause` 7 ms after the response.
   - 2 s later `cmd=play` → 200 in **5.0 ms**; one pushState `play`.
   - Final state `play`, same track: restored.
   - **Each command acted once** (2 pushStates, 2 journal lines). LAN `cmd=` (unknown) round trips 2.9–5.3 ms.
6. **Incident (logged in the same file) [V].** A probe meant to be read-only, `curl --head "…/commands/?cmd=volume&volume=abc"`, was executed by Volumio: Express routes HEAD to GET handlers. Journal: `Client requests Volume NaN`, `VolumeController::SetAlsaVolumeNaN`, one pushState.
   - No effect: `.26` has `disableVolumeControl: true`; afterwards volume 100, mute false, still playing the same track. Nothing to restore.
   - Lessons built into §3: the Worker only ever sends the device a GET it builds itself (never HEAD, never a client query); every value is validated before it reaches the device.
7. **Cloud host today [V].**
   - Unauthenticated `GET /robots.txt` → 200 in 154 ms from this workstation (edge round trip).
   - `GET /api/v1/commands/?cmd=` and `/api/v1/getState` → **404** (allowlist holds); `POST /api/v1/pluginEndpoint` without a cookie → 401.
   - The tunnel leg's latency is **[U]** (needs a signed-in browser).
8. **Panel tap paths [V].**
   - `volumio-panel.js:3442 _onCommand` → adapter `playPause/next/prev/seek/setVolume/toggleMute/setShuffle/setRepeat` → `_command(kind, event, data)` (`volumio-adapter.js:684`).
   - That holds the tap while stale (`_held`, `HELD_COMMAND_MS` 5 s, `_flushHeld` on the first verified pushState) or emits it on the socket.
   - `_onCommand` returns early when the state is `"unavailable"`, which `_handleConnectionLost` publishes on every close of a connected socket (`volumio-adapter.js:1415`).
   - `player-bar.js` snaps the volume thumb back after 5 s when a stale-held change was dropped (`_volResyncTimer`).
9. **Worker [V].**
   - `handle()` (`worker.js:456`) matches exact method and path.
   - `originRefusal()` (`:310`) refuses a missing, `null` or foreign Origin with 403 before any D1 read.
   - `authenticate()` (`:298`) is the one-query join plus the conditional `waitUntil` bump.
   - `forward()` (`:619`) applies `redirect: "manual"`, `DOWN_STATUSES` → 502, the pin 1 media-type check, the pin 1 headers and the response header allowlist.
   - `restRoute()` (`:661`) is the pattern the tap route follows: Origin → content type → size → auth → bounded body → forward.
   - The Worker has no rate limiting today; the D7 lanes are Pages middleware over D1 (`lib/device-lanes.js`).
10. **`Origin` on a same-origin fetch [I, Fetch spec].**
    - A `fetch()` POST (mode `cors`) carries the real origin even under the shell's `Referrer-Policy: no-referrer`. The "no-referrer → `Origin: null`" rule applies only to non-CORS modes: forms, which is why T70 round 6 gave the form pages `strict-origin`.
    - A same-origin **GET** carries no `Origin`, so a tap must be a POST for pin 3 to apply.
    - Must be proven in a real browser (BRT2).
11. **Rate Limiting binding [V by schema].** wrangler 4.116.0 `config-schema.json` has `ratelimits: [{ name, namespace_id, simple: { limit, period: 10 | 60 } }]`. Miniflare support in the harness is **[U]**.
12. **LAN page origin [V].** `connect({ host: location.hostname, port: 3000 })` (`volumio-panel.js:823`); `_httpBase()` = `http://{host}:3000`. The `:7777` page already talks cross-origin to `:3000` for the socket and `pluginEndpoint`. Volumio sends `Access-Control-Allow-Origin: *` and `Keep-Alive: timeout=5` [V].

---

## 2. Command set and wire format

### 2.1 Commands (client → route → device)

| `cmd` | `value` (JSON) | Bounds (Worker, 400 otherwise) | Device query (built by the Worker / LAN client) | Idempotent |
|---|---|---|---|---|
| `play` | absent | — | `cmd=play` | yes |
| `pause` | absent | — | `cmd=pause` | yes |
| `next` | absent | — | `cmd=next` | **no** |
| `prev` | absent | — | `cmd=prev` | **no** |
| `seek` | integer | 0 ≤ v ≤ 86400 (s) | `cmd=seek&position=<v>` | yes |
| `volume` | integer | 0 ≤ v ≤ 100 | `cmd=volume&volume=<v>` | yes |
| `mute` | absent | — | `cmd=volume&volume=mute` | yes |
| `unmute` | absent | — | `cmd=volume&volume=unmute` | yes |
| `random` | boolean | `true`/`false` | `cmd=random&value=true\|false` | yes |
| `repeat` | boolean | `true`/`false` | `cmd=repeat&value=true\|false` | yes |

- "Integer" means `Number.isInteger(v)`: no strings, no fractions, no exponent tricks after `JSON.parse`.
- The body is an object whose keys are exactly `cmd` (+ `value` where listed); any other key, or `value` on a no-value command, is a 400.
- The client clamps volume to 0–100 and seek to 0…shown duration (it already rounds or floors).
- The Worker can't see the track, so it bounds seek to one day. A seek past the end is Volumio's business, the same as on the socket.
- Adapter mapping from today's events: `transport/play|pause|next|prev`, `seek` (seconds), `volume` (integer | `"mute"` | `"unmute"`), `setRandom {value}` → `random`, `setRepeat {value}` → `repeat`. `setRepeat("one")` keeps today's documented gap (`repeat=false`).

### 2.2 Cloud: browser → Worker

```
POST /__litgui/cmd                          (exact path, empty query string)
Host: {uuid}.litgui.dev | {uuid}.litgui.app
Origin: https://{uuid}.litgui.dev           (exactly the device origin)
Content-Type: application/json              (media type; parameters ignored)
Cookie: __Host-lgd=…                        (sent by the browser; fetch credentials "same-origin")
Content-Length: ≤ 256

{"cmd":"next"}   {"cmd":"volume","value":42}   {"cmd":"random","value":true}
```

| Status | Body | Meaning for the client | Reached the device? |
|---|---|---|---|
| 200 | `{"ok":true}` | Volumio processed it (`"<cmd> Success"`) | yes |
| 400 | `{"error":"bad_command"}` | bug or tampering | no |
| 401 | `{"error":"Unauthorized"}` | `onUnauthorized` → shell session check → sign-in round trip | no |
| 403 | `{"error":"origin_required"\|"origin_mismatch"}` | — | no |
| 404 | `{"error":"not_found"}` | any other method (incl. HEAD, OPTIONS) or a query string | no |
| 413 | `{"error":"payload_too_large"}` | — | no |
| 415 | `{"error":"Content-Type must be application/json"}` | — | no |
| 429 | `{"error":"Too many requests"}` + `Retry-After` | toast, drop the waiting taps | no |
| 503 | `{"error":"unavailable"}` + `Retry-After: 5` | toast (T8) | no |
| 502 | `{"error":"device_unreachable"}` | toast | **unknown** (see §4.2) |
| 502 | `{"error":"device_refused"}` | Volumio answered `{"Error":…}`: not executed | no (refused) |
| 502 | `{"error":"bad_upstream_content_type"}` / `{"error":"upstream_redirect"}` | toast | unknown |
| 504 | `{"error":"upstream_timeout"}` | toast "didn't answer" | **unknown** |

Response headers (every status): the Worker JSON set (`X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, HSTS, `X-Robots-Tag`, `X-Frame-Options`, COOP, Permissions-Policy, `Cache-Control: no-store`). The 200 and the device-derived 502s also carry the pin 1 set `Content-Security-Policy: default-src 'none'; sandbox` and `Cross-Origin-Resource-Policy: same-origin`. No `Access-Control-*` header ever; no device header passes (the body is the Worker's, never device bytes).

### 2.3 Cloud: Worker → device

`GET https://{uuid}.{DEVICE_DOMAIN}/api/v1/commands/?<query from §2.1>`: a same-zone subrequest that goes to the tunnel origin, as `/albumart` and `pluginEndpoint` already do [V].
- Headers: `Accept: application/json` only; no Cookie, Authorization or Origin.
- `redirect: "manual"`, timeout 8 s (client 10 s, so the Worker answers first), **one attempt**.
- Response: media type must be `application/json` (pin 1, else 502). Body read bounded to 1 KiB; `response === "<cmd> Success"` → 200 `{"ok":true}`; an `Error` key → 502 `device_refused`; anything else → 502 `bad_upstream_content_type`.
- `DOWN_STATUSES` → 502 `device_unreachable`; timeout → 504.

### 2.4 LAN: page → Volumio

`fetch("http://{host}:3000/api/v1/commands/?<query>", { method: "GET", cache: "no-store", credentials: "omit", signal: AbortSignal.timeout(10000) })`.
- A CORS "simple" request (no preflight); the response is readable through Volumio's `ACAO: *` [V]. When the page is served by Volumio's own `:3000` (third-party UI) it is same-origin.
- Outcomes are mapped as in §2.2: 200 + Success = delivered, 200 + `Error` = refused, a network error or timeout = unknown.
- No `plugin/index.js` change. The rebuilt LAN bundle (`plugin/ui/litgui-panel.js`) is the whole LAN deliverable.

---

## 3. The Worker route (`tunnel-auth-worker/worker.js`)

`handle()` gains one line before the fall-through 404:
`if (p === "/__litgui/cmd" && m === "POST" && url.search === "") return tapRoute(request, env, ctx, deviceId, origin);`

`tapRoute` checks in this order (cheap and D1-free first, as `restRoute`):
1. `originRefusal()`: 403, no D1.
2. Media type `application/json`: 415.
3. Declared `Content-Length` > 256: 413; then `readBounded(body, 256)`: 413.
4. `JSON.parse` + the §2.1 table: 400 `bad_command`. Nothing about the session is revealed.
5. `authenticate()`: **the one D1 query** (+ the existing conditional bump under `waitUntil`); 401 / 503 (DbError).
6. `env.TAP_LIMITER.limit({ key: "dev:" + deviceId })` → `{ success:false }` → 429 `Retry-After: 10`. A missing binding fails closed: 503 + log `config-invalid: TAP_LIMITER`.
7. One upstream GET (§2.3) and the response mapping. Log `tap <deviceId> <cmd> <status>`: never the value, never the cookie.

The routing table in `T70-DESIGN.md` §3.2 gains one row, `POST /__litgui/cmd | cookie + Origin + JSON ≤ 256 B | Worker builds GET /api/v1/commands/ (§T70-T)`. The file header's allowlist comment names it. `wrangler.toml` per env (T9):
```toml
[[env.preview.ratelimits]]
name = "TAP_LIMITER"
namespace_id = "<Jon picks, unique per account>"   # e.g. "7001" preview, "7002" prod
simple = { limit = 30, period = 10 }
```
`/__litgui/cmd` is not forwarded under its own name. The device sees only `/api/v1/commands/`, which stays off the browser-facing allowlist (still 404 if requested directly).

---

## 4. At-most-once delivery

### 4.1 One request per tap, one upstream call per request
- **Client:** a tap becomes exactly one `fetch`. No code path calls it again: no retry on any status or exception, and nothing is held for later (held taps are removed, §5.2).
- **Worker:** exactly one `fetch` to the device per accepted request. No retry; a timeout aborts the subrequest and answers 504.
- **Device:** Volumio executes each request it receives once [V, §1.5].
- **Rejections before forwarding** (400/401/403/404/413/415/429/503) are decided before any upstream byte is sent; the device never sees them.

### 4.2 When the outcome is unknown
A timeout (504, or the client's 10 s abort), a 502 after forwarding, or a network error mid-request. The tap may or may not have acted. Volumio has no request id, so this can't be resolved by asking. The client then:
- never resends;
- shows "Your player didn't answer. Check what's playing.";
- requests state: `getState` on the socket if it is open and verified, otherwise the running wake/reconnect verification delivers it;
- shows the truth when the pushState comes.

This replaces T70-L's residual, which was invisible: a held tap could be lost in the window after the probe's pong, with no signal to anyone. Now every tap has its own outcome, and the unknown case is shown, not silent.

### 4.3 Transport-level resends [I/U]
Below the app, a browser may resend a request it believes was never processed:
- a reused keep-alive connection the server had already closed (LAN: Volumio's `Keep-Alive: timeout=5` [V]);
- an HTTP/2 GOAWAY or REFUSED_STREAM for an unprocessed stream (Cloudflare edge).

In both, the server hadn't read the request, so a resend isn't a second delivery **[I]**. Whether Cloudflare or cloudflared ever replay a subrequest to the origin after sending it is **[U]**: the Workers docs say a lost connection surfaces as an exception for the caller to handle, and we never retry. Two mitigations come for free:
- every tap except `next`/`prev` is idempotent by construction (T3/T4: explicit play/pause, absolute volume/seek/random/repeat), so a duplicate below the app would be harmless;
- POST is never sent as TLS 1.3 / QUIC 0-RTT early data by browsers, and Cloudflare refuses non-GET early data **[I]**, so a network attacker can't replay a captured tap.

The `.26` journal counts every REST command (`Client requests Volumio <cmd>`), so the phone test measures duplicates directly (§8.4).

### 4.4 Ordering and the per-page queue (T5)
Parallel requests could reach the device out of order: separate HTTP/2 streams, separate Worker isolates. A fast pause→play could then end paused. So the adapter keeps **one tap in flight**:
- A waiting tap of the same absolute kind is replaced by the newer one (last volume, last seek, last play/pause, last random, last repeat). `next`/`prev` each keep their own place.
- At most 8 waiting.
- A tap that waited > 5 s (wall clock, checked when its turn comes) is dropped with no toast (the user has moved on) and a state request.
- A 401 or 429 drops every waiting tap.

### 4.5 Rate limits per device lane (D7, T9)
D7's lesson: key by the device, not by the shared NAT IP, so one household device can't starve another. The tap budget is charged **after** auth. An attacker who only knows a UUID can't drain it; only the signed-in owner's own page (or a stolen cookie) can. Limit 30 per 10 s per device: about 10× a human's sustained tapping. In practice the client queue already caps a page at one request per round trip. No D1: the hot path stays one query. The D7 D1 lanes for challenge/token are unchanged.

---

## 5. Client design (ha-volumio-ws `frontend/src`)

### 5.1 Transport
`VolumioAdapter` gains a `_tapRequest(cmd, value)` hook:
- base (LAN): `[url, init]` for §2.4;
- `CloudAdapter` override: `POST ${location.origin}/__litgui/cmd` with a JSON body, `credentials: "same-origin"`.

`_command(kind, event, data)` becomes `_tap(kind, cmd, value)` → the §4.4 queue → `fetch` → an outcome of `ok | refused | not_delivered | unknown | auth | limited`. The `HAAdapter` is untouched (HA services). The socket stays for state, queue, browse, favourites, play-from-queue and `callMethod`.

### 5.2 Held taps removed
- Deleted: `_held`, `_flushHeld`, `_dropHeld`, `HELD_COMMAND_MS`, and the flush in `_setStale(false)`.
- The held-seek `uri`/`pos` keying goes; T10 replaces it.
- The trace line "stale (taps held)" becomes "stale".
- `player-bar.js`'s 5 s `_volResyncTimer` is replaced by a resync on the adapter's tap-failure event.
- Existing W unit cases that assert held behaviour (W5a–d, R5, R6, R7, L1 "held tap sent once", L12 "held tap sent exactly once") are rewritten to assert that the tap went at once over HTTPS, exactly once, and nothing went on the socket. They pin the removed contract, so they are updated, not kept.

### 5.3 Effect on the UI and the wake
- Taps never wait for the socket or for wake verification. A tap during "Updating…", during a probe, or while the socket reconnects (T7) is sent at once.
- Wake verification stays, but only for the **state**: the ping-then-getState probe, the 2.5 s deadline, the socket-gone shortcut and the "fresh after the probe's own pong" rule decide when "Updating…" clears and when a dead socket is replaced.
- T7 changes `_handleConnectionLost`: a close keeps the last state, marked stale. `"unavailable"` is published only together with `_reportTrouble`. The panel's `state === "unavailable"` guard then blocks taps only when there is genuinely nothing to show.
- T10: the seek bar is inert while `stale`.
- Feedback (T6): an adapter `onTapFailed({ cmd, outcome })` hook → the panel's existing toast; the player bar resyncs the volume thumb; the adapter requests state (§4.2).
- Cloud `auth` → the existing `onUnauthorized` hook (`litgui-unauthorized` → the shell's single-flight session check → sign-in card). This is how a `pluginEndpoint` 401 behaves today [V].

### 5.4 P2 (T70-L review 4) — closed
P2: a second hide/show within the 500 ms debounce clears the probe; until the trailing check, a buffered pushState counts as verified. It (a) flushed held taps into a possibly dead socket and (b) cleared "stale". (b) also makes the trailing check skip the probe (it runs only `if (this._stale)`, `volumio-adapter.js:1588`), so a dead socket shows old state as fresh until the ping watchdog, about 30 s.
- (a) **closes by removal**: nothing is held, so nothing can be flushed (W-T5 proves no socket frame ever carries a tap).
- (b) is fixed:
  - A `_verifyPending` flag is set when the page hides, and by `_reconnectFresh`.
  - It is cleared only where verification really completes: the pong to the probe's own ping (`_pongSeq >= _probeSeq`, today's `:1045`), or a new socket's handshake.
  - `_onPushState` treats `_verifyPending` like a running probe (shown, not fresh).
  - The trailing debounce check runs when `_verifyPending || _stale`.
  - The flag is independent of every timer, as the review asked.

### 5.5 P3 — wording
The exactly-once residual T70-L documented ("about one round trip after the post-wake pong") no longer exists for taps. It is rewritten as: *"Taps don't use the socket (T70-T). The socket's frames carry no ack; a send after the probe's pong reaches the server typically within one round trip, but no bound is enforced."* This text replaces the comment in `_onPushState` (`volumio-adapter.js:1190-1200`) and, at merge time, `T70-DESIGN.md` §8.3's "Not guaranteed: exactly-once…" sentence (it lives on the T70-W branch, see §0).

---

## 6. Security

| Threat | Before T70-T | With `/__litgui/cmd` |
|---|---|---|
| Cross-site page (any origin) | Can't use WS/REST: no cookie (Lax), Origin refused | Same: POST from another site → Lax cookie not sent; `Origin` ≠ device → 403 before D1; `application/json` forces a CORS preflight, and `OPTIONS` → 404, so the POST is never sent |
| Sibling device host (`{other}.litgui.dev`, same-site) | Lax cookie *would* be sent on same-site requests, but `__Host-` makes it host-only and pin 3 refuses the foreign Origin | Same: host-only cookie, Origin exact match → 403 |
| Compromised shell page (XSS on the device host) | WS = full Volumio control incl. `installPlugin`; `pluginEndpoint` reaches any plugin (ruled residuals) | Nothing new: the tap route is a strict subset (10 commands, bounded values) |
| Stolen `__Host-lgd` cookie (non-browser client, can forge Origin) | Same full WS control for ≤ 12 h | Nothing new; the limiter (T9) bounds tap spam per device |
| UUID-only attacker | 401 everywhere | 401; the limiter is charged after auth, so the owner's budget can't be drained |
| Parameter injection | — | Worker builds the query from a fixed table; integers via `Number.isInteger` + bounds; booleans by `typeof`; no client string reaches the device; the client's query string is refused (404) |
| Method confusion (HEAD executes on Volumio, §1.6) | — | Only `POST` is routed; the device leg is always a Worker-built `GET` |
| Response smuggling / sniffing | pin 1 on forwarded bytes | Device bytes never reach the browser: Worker JSON + pin 1 headers |
| LAN | Volumio `:3000` REST is unauthenticated GET for anyone on the LAN (stock) | Unchanged; LitGUI adds no new LAN surface (no plugin route) |

Fail-closed points:
- an invalid `workerConfig` or a missing `TAP_LIMITER` → 503;
- a D1 error → 503 (never 401, never a bounce);
- an unknown command or value → 400 before auth.

Method: POST only. Abuse limits: T9, plus the 256 B body cap.

---

## 7. Phase 9 fit (not built)
Native lock-screen, notification and headset controls send the **same body to the same route**. Phase 9 adds one auth branch to `tapRoute`, shaped like this:
- `Authorization: Bearer <device-scoped token>` (option B; audience e.g. `litgui-device-cmd`, `dev` claim = host device, short-lived, the same single-query session + ownership join through its `jti`);
- no `Origin` requirement on that branch, because a bearer token is not an ambient credential (the CSRF reason for pin 3 doesn't apply);
- cookie requests keep the Origin check.

It still needs its own Phase 9 design:
- `toggle` (headset buttons without state);
- a state read without the socket: Android MediaSession can hold state from a foreground socket, but iOS needs the device → server push path X-2 lacks;
- Capacitor's `capacitor://localhost` origin, which makes the cookie path cross-origin, so CORS would be needed for option C;
- for a bundled LAN copy, iOS ATS for `http://` LAN (`NSAllowsLocalNetworking`) **[I]**.

Nothing here constrains option B or C.

---

## 8. Test plan
New scratch harness `C:\dev\t70t-harness`, a copy of `C:\dev\t70w-harness` (outside the repos, as before). `fake-volumio.mjs` gains `GET /api/v1/commands/` with a per-command journal (count, order, timestamps) and switchable behaviours: `{"Error"}`, hang, close mid-response, text/html, 302. Every new case must fail on the current tips (`7f060a4` / `c0c9f80`) or pin a new contract.

### 8.1 Unit (node, adapter against a fake fetch + fake socket; W-T series)
- **Mapping:** each panel command → the exact LAN URL (§2.4) and the exact cloud body (§2.2), incl. mute/unmute, random/repeat booleans, `setRepeat("one")`.
- **One fetch per tap:** for every outcome (200, 200+Error, 401, 403, 429, 502, 503, 504, fetch reject, client timeout), exactly one fetch and zero socket frames for the tap.
- **Not held** (fail on `7f060a4`):
  - while stale, during a probe, and with the socket closed/reconnecting, a tap is sent at once;
  - a later fresh pushState sends nothing more.
- **Queue:**
  - pause→play arrive in order;
  - three volume taps during one in-flight request → one waiting, latest value;
  - next, next → two requests;
  - > 5 s waiting → dropped, no fetch;
  - 401 and 429 drop the waiting taps.
- **Outcomes:**
  - `auth` calls `onUnauthorized`;
  - failures call `onTapFailed` and request state (`getState` on a verified socket only);
  - the volume thumb resyncs.
- **T7:** a close keeps the last state (stale); `"unavailable"` comes with `_reportTrouble` (fail on `7f060a4`).
- **T10:** seek while stale sends nothing.
- **P2** (fail on `7f060a4`): hide → show → hide → show inside 500 ms, then a buffered pushState before the trailing check → stale stays, the trailing check probes, and only the probe's own pong + the following pushState clear it.
- **Updated:** W5a–d, R5–R7, L1, L12 assert the HTTPS path (§5.2).

### 8.2 Worker harness (miniflare, `harness-worker.js` upstream stub; T-W series)
- Valid cookie + Origin + JSON for each of the 10 commands → the stub sees exactly one `GET /api/v1/commands/?<exact query>` with only `Accept`; response 200 `{"ok":true}` with the §2.2 headers.
- `GET`, `HEAD`, `PUT`, `OPTIONS /__litgui/cmd`, a query string, `/__litgui/cmd/` → 404; **the stub sees nothing** (HEAD is the §1.6 lesson).
- Origin missing, `null`, a sibling device origin, the site origin → 403 with zero D1 reads.
- Content types `text/plain` and form-urlencoded → 415. 257 B declared, and a streamed body without length → 413.
- Bad values → 400, stub untouched: unknown cmd, extra key, `value` on `next`, volume `-1`/`101`/`1.5`/`"50"`/`null`, seek `-1`/`86401`, random `"true"`/`1`, invalid JSON, array body.
- Auth: no cookie, expired, other device, wrong owner, ended session → 401; D1 throws → 503; **exactly one D1 statement per accepted tap** (count `prepare`).
- Upstream outcomes:
  - Success → 200;
  - `{"Error":…}` → 502 `device_refused`;
  - `text/html` → 502;
  - 302 → 502 `upstream_redirect`;
  - 530/502 → `device_unreachable`;
  - a hang past 8 s → 504;
  - each with exactly **one** upstream request, never a retry.
- **Limiter [U: miniflare `ratelimits` support]:**
  - 31 taps in 10 s for one device → 30 upstream, then 429 + `Retry-After`;
  - another device unaffected;
  - unauthenticated floods don't charge the lane;
  - a missing binding → 503.
- Existing T70 suites (T70 543, T69 414, stub 65/65) unchanged.

### 8.3 Browser (Playwright over the harness proxy; BR-T / LBR-T series)
- **BRT1 (dead socket):** freeze the page until the device drops the socket (BR8's method), unfreeze, tap Next immediately → the stub's journal shows exactly one `next` within 1 s; no socket frame carries `next`; "Updating…" clears with the new title.
- **BRT2 (Origin):** the shell's tap fetch carries `Origin: https://{device}` under the shell's `Referrer-Policy: no-referrer` (§1.10 [I]); the Worker accepts it.
- **BRT3:** double Next right after the wake → exactly two `next` in the journal, in order.
- **BRT4:** the stub hangs → one request, toast "didn't answer", no second request within 15 s, the state refreshes.
- **BRT5:** the session ended → the tap's 401 → the shell's session check → the sign-in card (no second tap request).
- **BRT6:** a cross-origin page (another harness host) POSTs to `/__litgui/cmd` → blocked at preflight, the stub sees nothing.
- **LBRT1/2 (LAN `:7777`):** the same as BRT1/BRT3 against the fake `:3000`; the CORS response is readable.

### 8.4 Only the phone / `.26` / real Cloudflare prove
- Jon's phone after a long lock: a tap right after unlock acts within about 1 s on cloud and LAN.
- **The `.26` journal shows exactly one `Client requests Volumio <cmd>` per tap**: double Next → 2 `next`. Counted with `journalctl -u volumio | grep "Client requests"` (read-only).
- Tap latency through the tunnel [U].
- Browser behaviour on a stale HTTP/2/3 connection after unlock (§4.3) [U].
- Whether Cloudflare/cloudflared ever replay an origin request [U].
- The rate-limit binding on the real edge [U].
- Safari/iOS (T59 list).
- `pluginEndpoint`-style 401 → sign-in on the phone.

---

## 9. Build plan after approval (touch list)
- **ha-volumio-ws:**
  - `frontend/src/adapters/volumio-adapter.js` (tap transport + queue, held taps removed, T7, P2, P3 comment);
  - `adapters/cloud-adapter.js` (`_tapRequest`);
  - `volumio-panel.js` (`onTapFailed` → toast);
  - `components/player-bar.js` (resync on failure, T10);
  - rebuilt bundles: cloud → `litgui-site-t70t/tunnel-auth-worker/shell-src/litgui-cloud-panel.js`, LAN → `plugin/ui/litgui-panel.js`, HA. `plugin/index.js` unchanged.
- **litgui-site:** `tunnel-auth-worker/worker.js` (`tapRoute`, the routing line, header comment), `tunnel-auth-worker/wrangler.toml` (T9 binding per env), the `T70-DESIGN.md` §3.2 row; `[CI Skip]` on every commit.
- **Reviews** (per Jon's ruling): codex code + codex security + GLM security (Bedrock US).
- **Rollout (orchestrator):**
  - preview Worker deploy = E + the T70-T Worker + shell overlay (not a whole-branch deploy that drops E files; the T70-L lesson);
  - the `.26` LAN copy of `plugin/ui/litgui-panel.js` (backup first);
  - Jon's phone test (§8.4).

---

## 10. Risks, residuals, carried
- **Residual:** an unknown outcome (timeout/network mid-request) can't be resolved without device acks. It is shown and never resent (§4.2).
- **Risks:**
  - transport-level resend behaviour [U] (§4.3; idempotent commands make it harmless except `next`/`prev`);
  - the limiter is approximate per location;
  - `fetch` Origin under `no-referrer` [I] until BRT2.
- **Residual:** Volumio's "Success" means "processed", not "had the effect" [V]. State is only ever taken from pushState.
- **Residual (unchanged, ruled):** the WebSocket keeps full Volumio control; `pluginEndpoint` reaches any plugin; the LAN REST API is open (stock Volumio).
- **Carried to T71:** rebase onto `worker.js` (`tapRoute`) and the `wrangler.toml` binding. Entitlement is not checked per tap: a lapsed device's tunnel is stopped by the wrapper (B-1), so taps get 502.
- **Carried to T59:** the T9 binding in prod `wrangler.toml` (namespace id); the plugin release carries the rebuilt LAN bundle; merging E's and T70-W's `T70-DESIGN.md` (§0); Safari/iOS evidence.
- **Carried to Phase 9:** §7 (bearer branch, `toggle`, state without a socket, Capacitor origin, ATS).
- **Session incident:** §1.6 (one unplanned HEAD executed `volume NaN` on `.26`; no effect; logged).

---

## 11. Build deltas (what the build did differently from, or added to, §1–§10)

Built 2026-12-18 on both `feat/T70T-https-taps` branches. Everything not listed here was built as written.

### 11.1 Corrections to the Step 0 facts
1. **§1.8 / T7, the "unavailable" guard.** The design said a socket close blanks the player and the panel then refuses every tap (`volumio-panel.js:3445`). Reading the code again: the close did fire an "unavailable" state event, but the panel renders from `adapter.getState()`, which kept returning the last pushState, so the screen kept the last state and the guard never fired after a close. Taps were not refused; they were held (T70-W). The build therefore implements T7 in the adapter: `getState()` returns "unavailable" only while the connection is in trouble (`_unavailable`, set by the `_reportTrouble` condition, lifted by the next pushState). Before T70-T the screen never showed "unavailable" once it had a state; now it does, on trouble only.
2. **T7 on LAN.** `_reportTrouble` used to return early without a hook (LAN sets none). The trouble condition is now evaluated first, so LAN also shows "unavailable" on trouble (first connect failed, two reconnects failed in a row); the hook call stays cloud-only.

### 11.2 Client details the design left open
3. **Queue details (§4.4).** A replaced waiting tap is removed and the newer one goes to the end of the queue (it keeps its own tap order). When 8 taps are already waiting, the new tap is dropped (no toast).
4. **Outcomes.** LAN: 200 + `"<cmd> Success"` → ok; a body with `Error` → refused; anything else (network error, timeout, unreadable or other answer) → unknown. Cloud: 200 without `{"ok":true}` and any status outside the §2.2 table → unknown. Toast copy: unknown → "Your player didn't answer. Check what's playing."; not_delivered, refused and limited → "Couldn't reach your player." (T6 has two strings; refused and limited use the first).
5. **Client timeout.** The 10 s limit is the adapter's own timer + `AbortController` (not `AbortSignal.timeout`), so it also covers reading the answer and follows the page's clock.
6. **T10 in two places.** `adapter.seek()` sends nothing while stale (this also covers the panel's keyboard seek), and the player bar's progress bar ignores clicks while stale. Seek is clamped to 0…shown duration (0…86400 when the duration is unknown).
7. **Volume thumb resync.** The panel counts failed taps (`_tapFailures`) and binds it to both player bars (`.tapFailures`); a change resyncs the sliders. The 5 s `_volResyncTimer` is gone.
8. **`stop()`** is outside the tap allowlist (T3) and unused by the panel; it now emits the socket event directly (it used to go through the held-tap path).
9. **Unit cases rewritten** beyond the §5.2 list: L7, L8, L10, L11 and R1 also asserted a tap "sent once, through the socket"; they now assert one HTTPS request and no socket frame. R6 (held seek keyed to the queue entry) became the T10 case.

### 11.3 Worker details
10. **Upstream mapping (§2.3).** Statuses are checked in this order: `DOWN_STATUSES` → 502 `device_unreachable`; any 3xx → 502 `upstream_redirect`; media type not `application/json` → 502 `bad_upstream_content_type`; then the bounded body. A non-200 JSON answer without `Error` (for example a 404) → 502 `bad_upstream_content_type`. The 8 s abort covers reading the body too.
11. **Body decoding.** The tap body must be valid UTF-8 (`TextDecoder` fatal) before `JSON.parse`; `cmd` must be a string and an own key of the command table (`__proto__`, `toString` → 400).
12. **Logging.** `tap <deviceId> <cmd> <status>` is logged for the upstream outcome and for 429; never the value or the cookie.
13. **`namespace_id`** (T9: "Jon picks"): the build uses `"7001"` (preview) and `"7002"` (prod), the design's examples. Jon confirms they are unique in the account before the first deploy.
14. **Miniflare `ratelimits` [U → V].** `wrangler dev` 4.116.0 simulates the binding locally (`env.TAP_LIMITER (30 requests/10s) Rate Limit local`); T-W8 ran against it.

### 11.4 Tests (scratch harness `C:\dev\t70t-harness`, outside the repos)
- A copy of `t70w-harness` (frontend wake suites, browser suites, fake Volumio); the server-side T69/T70 suites, helpers and D1 state come from `t70e-harness`, because the litgui-site branch is E-based.
- New: `t70t-tap-unit.mjs` (W-T1–W-T9), `t70t-worker-http.mjs` (T-W1–T-W8), BRT1–BRT6 in `t70-browser.mjs`, LBRT1–LBRT2 in `t70l-lan-browser.mjs`. `fake-volumio.mjs` gained `GET /api/v1/commands/` (journal + switchable answers) and a journal of every socket event a page sends; `harness-worker.js` gained a stub for the device's command API (`/__harness/tap`, `/__harness/tapcalls`).
- BRT2 [I → V]: Chromium sends `Origin: https://{device}` on the shell's same-origin `fetch()` POST under `Referrer-Policy: no-referrer` (read from the headers Chrome sent, CDP `requestWillBeSentExtraInfo`).
- `t70e-http.mjs` (E's Pages challenge suite) was not run: it needs E's step-3 `CHALLENGE_KEYS` dev setup, and T70-T changes no Pages code.

### 11.5 Round 2 (reviews of `baceeae` / `a4f077b`: codex code HOLD, codex security HOLD, GLM security OK)
1. **Seek revalidated at dispatch.** A waiting seek is sent only if the state is fresh, the shown track (uri + queue position) is the one it was tapped on, and no next / prev sent before it is still waiting for its effect (`_trackTap`: set when a next / prev is sent, "answered" when it returns, cleared by the first pushState after that; an ok answer asks for the state). Otherwise it is dropped without a request.
2. **Unknown outcome stops the queue.** On "unknown" (timeout, network error, redirect, unreadable) every waiting tap is dropped, the controls are resynced, fresh state is asked; one toast (the existing one).
3. **Wake `force` vs T7.** The forced early report after one failed wake reconnect still starts the shell's session check, but "unavailable" needs the real trouble threshold (first connect failed, two reconnects in a row, 4401 / 4503).
4. **Dropped taps resync.** New adapter hook `onTapDropped({cmd})` for taps that never left (replaced, queue full, waited > 5 s, invalid, seek no longer valid, dropped behind an unknown / 401 / 429); the panel resyncs the controls without a toast. The player bar also resyncs its range inputs on every pushed volume change.
5. **LAN `redirect: "error"`**: a redirect is never followed and counts as "unknown".
6. **Client value validation.** `_tap` drops (no request) any value that is not a boolean (random / repeat) or a finite integer in range (volume 0–100, seek 0–86400), and any value on a no-value command; the seek clamp ignores a non-numeric duration (no NaN seek).
7. **Limiter exception.** `TAP_LIMITER.limit()` is wrapped: a throw answers 503 `{"error":"unavailable"}` + `Retry-After: 5`, nothing reaches the device (logged `tap-limiter-error`).
- Tests: W-T10–W-T15 (unit), T-W9 (Worker), BR7c (the real queue-drop path in the open player: a volume tap behind a 6 s Next expires and the thumb returns), BR8c (a tap between refused wake reconnects reaches the device and the player keeps its last state), BRT4 (the fake applies the command and loses the reply; a second Next made inside the wait limit is never sent; the screen shows the device's real track). W-T1/W-T2 now let the pushState after a next / prev arrive before the following seek (fix 1).
- **Not built (Jon):** transport-level GET resend (codex code P1). Measurable in the harness [I]: the fake Volumio journals every command with its arrival time, so a fake that closes a kept-alive connection right after reading a request (no answer) would show whether Chromium (LAN) or the Worker leg resends it as a second journal entry.

### 11.6 Round 3 (re-reviews of `44e2dd0` / `36a9e64`: codex code HOLD, codex security HOLD, GLM OK)
1. **Seek guard: one rule instead of the round-2 latch.** A seek records the visible track identity (uri + queue position) at tap time. Every track-changing send (next, prev over HTTPS; play from queue, replace-and-play, play playlist on the socket) opens a transition with its `from` identity. It is verified by a pushed state with another identity. After the command's answer (or 3 s, for socket sends) the device is asked for its state; a reply still showing `from` keeps the transition and it is asked once more 3 s later, and the reply to that second request ends it (Next on the last track changes nothing). A rejection of the transition's own command (not delivered, refused, 429, 401) ends it; other commands never do. A seek is sent only if the state is fresh, the visible identity equals its tap-time identity, and no unverified transition has that identity as `from`. [I] Bound: after a Next that changes nothing, seeks on the shown track are dropped for up to ~6 s.
2. **Volume resync scoped.** The panel resyncs the slider only for a dropped **volume** tap. The player bar never writes the slider while it is being dragged (`input` … `change`); a resync requested meanwhile is applied when the drag ends without a new value (cancel / blur) and is superseded by the drag's own `change`.
3. **Refresh barrier.** After an unknown outcome, a tap entered afterwards waits for the next pushState (the requested fresh state); none within 3 s → the waiting taps are dropped without a toast (reported to `onTapDropped`).
4. **Cloud `redirect: "error"`** on the tap fetch.
5. **T-W9** also asserts `Retry-After: 5` (the Worker already sent it; no Worker change this round).
- Tests: W-T16–W-T22 (unit), BRT4 asserts the second click's own outcome from the wake trace ("tap next: unknown" then "tap next: dropped"), BR8c clicks only after the first refused upgrade. The unit fakes now move the device's track when they answer a next / prev, as Volumio does; W-T1/W-T2/W-T7/W-T10 follow that.
- Known limit [I]: Lit's `.value` binding of the volume slider still applies a pushed volume during a drag (pre-existing; only the adapter-driven resync is guarded).

### 11.7 Round 4 (re-reviews of `552c164` / `4720e0d`: codex code HOLD, codex security HOLD, GLM OK)

> **Superseded by §12 (round 5, Jon ruling T12+).** The client-side transition epoch, verified-epoch rule, refresh barrier and per-seek verification described here are removed; the device checks taps.
1. **Seek rule: global transition epoch, no attribution of pushes.** Every track-changing send (next, prev over HTTPS; play from queue, replace-and-play, play playlist on the socket) increments `_epoch`. When the outcome of the latest one is known (its HTTPS answer, whatever it is; 3 s after a socket send) the adapter sends one state request; the reply to it (the next pushState the adapter accepts as fresh, after any wake-probe check) sets `_verifiedEpoch` to the epoch whose outcome was known at request time. A pushed state never verifies anything by itself. A seek is sent only if `_verifiedEpoch === _epoch`, the state is not stale, and the visible track identity equals its tap-time identity; otherwise it is dropped silently (no toast). Requests count only when actually sent: one owed while the socket is not fresh is sent at the next fresh state or handshake; one unanswered for 3 s is sent again; a timeout never verifies. The per-transition `from` matching and the two-reply rule are gone.
2. **Barrier releases only on verified state.** After an unknown outcome the refresh barrier ends only with the reply to the state request sent after that outcome, accepted as fresh (a buffered pre-pong push during a wake does not count); otherwise new taps are dropped after 3 s, no toast.
3. **Volume drag ends on pointer release.** `pointerup` / `pointercancel` close the drag one tick later (after the native `change` commits) and `blur` closes it at once, so a drag released on its start value clears `_volDragging` and applies a pending resync.
- **UX cost [I]:** a seek tapped within about one state round trip of any track change (and while a track change's answer is out) is dropped silently; the user taps again. After a Next with no reply to the state request, seeks stay dropped until a reply arrives (re-sent every 3 s).
- [I] The reply to a state request cannot be told apart from an unrelated push on the wire (Volumio's getState answers with a plain pushState); the first push accepted as fresh after the request is taken as its reply.
- Tests: W-T23–W-T27 (unit). W-T16, W-T17 and W-T19/20 (round-3 attribution cases) were removed: they pinned the per-transition rule this round replaces. W-T18 (Next ok, Prev 503, old-track seek dropped) still holds.


---

## 12. Round 5: device-checked taps (Jon ruling T12+, 2026-12-19)

The round-4 re-reviews (codex code HOLD, codex security HOLD, GLM OK) agreed on the root cause: stock Volumio answers Next before its stop → play chain changes the track, and socket.io state frames carry no request correlation, so the browser cannot prove that a seek still targets the song the user saw. Jon ruled **T12+**: the LitGUI plugin on the device checks taps. This replaces T12 (tap ids alone) and the round-2–4 client verification (§11.5–11.7).

### 12.1 Volumio `pluginEndpoint` findings [V, read-only on `.26`, `/volumio/app`]
- `rest_api/index.js:54-55`: `GET` and `POST /api/v1/pluginEndpoint` → `pluginRestEndpoint`. The payload is `req.body` (JSON, `body-parser` default 100 kB) or the query. `executeRestEndpoint(payload)` looks up `payload.endpoint` in `commandRouter.getPluginsRestEndpoints()` and calls `commandRouter.executeOnPlugin(type, name, method, payload.data)` (`index.js:1089`: `return thisPlugin[method](data)`).
- **Synchronous response body: yes.** A returned promise (native or kew) is adopted by a kew deferred; resolve → `200 {"success": true, "data": <value>}` (`{"success": true}` for a falsy value); reject → `200 {"success": false, "error": <reason>}`. An unknown endpoint → `200 {"success": false, "error": "No valid Plugin REST Endpoint: <name>"}`. The HTTP status is always 200 (no 400 from this path).
- Registration: `commandRouter.addPluginRestEndpoint({endpoint, type, name, method})` (`index.js:2110`), removal `removePluginRestEndpoint({endpoint})`. The LitGUI plugin registers `{endpoint: "litgui-tap", type: "user_interface", name: "litgui", method: "tapEndpoint"}` in `onStart` and removes it in `onStop`.
- Command calls used (`index.js`): `volumioPlay` (1403), `volumioPause` (83), `volumioNext` (101), `volumioPrevious` (95), `volumioSeek` (1444, seconds), `volumiosetvolume` (131; `"mute"` / `"unmute"` as the REST API passes them), `volumioRandom` (1559), `volumioRepeat(repeat, false)` (1587), `volumioGetState` (107, synchronous `stateMachine.getState()`).
- `stateMachine.next()` (`statemachine.js:1153`) returns nothing: it starts `stop() → currentPosition = getNextIndex() → play()` and returns at once (the root cause above). `previous()` while playing first seeks to 0 (restarts the track) unless a second previous comes soon (`previousTrackonPrev`). Repeat-single makes next replay the same index.
- No new tunnel ingress or provisioning change: `/api/v1/pluginEndpoint` is already the Worker's forwarded REST path.

### 12.2 Device side (`plugin/tap-command.js`, wired in `plugin/index.js`)
- One handler, two entries: Volumio's `POST /api/v1/pluginEndpoint {endpoint: "litgui-tap", data}` (cloud, through the Worker) → `tapEndpoint(data)`; the plugin's Express `POST /api/tap` (LAN). The Express route keeps the P-1 Host allowlist, the same-host CORS rule and requires `Content-Type: application/json` (415 otherwise).
- Body `{id, cmd, args?, at?}`: `id` 22 base64url chars (128 bits, client-generated); `cmd` one of `play`, `pause`, `next`, `prev`, `seek`, `volume`, `mute`, `unmute`, `random`, `repeat` (toggle stays excluded, T3); `args = {value}` for seek (integer seconds 0–86400), volume (0–100), random / repeat (boolean), absent otherwise; `at = {uri, position}` for seek only (the track identity the user saw: Volumio's `uri` and queue `position`). Anything else → 400 `{"error":"bad_command"}` (LAN) or a rejection `"bad_command"` (pluginEndpoint), and nothing reaches Volumio.
- **Exactly once by id:** `id → promise of the answer`, LRU of 512 entries, 10 min. A repeat returns the stored answer and runs nothing; a repeat while the first still runs waits for it. **Residual: the map is in memory; a plugin restart (or more than 512 newer taps, or 10 min) forgets ids, so a retry after that runs again.**
- **One at a time:** a single FIFO; each tap finishes (including its track-change wait) before the next starts. Every Volumio call is bounded at 5 s (a call that never settles → `timeout`).
- **Track changes (next / prev):** the plugin reads the state before the call, then polls `volumioGetState()` every 100 ms: another identity → `ok`. The same identity after the player visibly reacted (status changed and came back, or the position jumped back, e.g. prev restarting the track) and held still for two polls → `unchanged`. Neither within 4 s → `unchanged` if the player is back in its starting status, else `timeout`. [I] A repeat-single Next whose stop/play flicker falls between polls takes the 4 s path (`unchanged`).
- **Seek:** the state is read right before seeking; the seek runs only if `{uri, position}` equals `at`, else `stale` (no Volumio call). A value past the current duration → `refused` (no call).
- Answer `{id, outcome, state}`: outcome `ok | unchanged | timeout | stale | refused` (refused = Volumio rejected the call, or seek past the end); `state` = `volumioGetState()` after the command.

### 12.3 Transport
- **Cloud:** `POST /__litgui/cmd` keeps the host gate, Origin check (403 before D1), `application/json` (415), the one-query session/ownership check, `TAP_LIMITER` (30 / 10 s per device after auth; a missing or throwing binding → 503) and value validation (now the §12.2 shape; body cap 4 KiB for the uri). The Worker forwards a body **rebuilt from the validated fields** to `POST {device}/api/v1/pluginEndpoint` `{endpoint: "litgui-tap", data: {id, cmd, args?, at?}}` (`Accept` + `Content-Type` only, 8 s, `redirect: "manual"`, one attempt). Plugin answer `{success: true, data}` with `data.id` equal to the tap's id and a known outcome → 200 `{id, outcome, state}` (re-serialised, pin 1 headers); `{success: false}` → 502 `device_refused` (the plugin refused it or isn't running); anything else → 502 `bad_upstream_content_type`; down → 502 `device_unreachable`; timeout → 504. The `GET /api/v1/commands/` forwarding is removed (clean cutover).
- **LAN:** `POST http://{host}:{plugin port}/api/tap`, the port read from `cloud-config.json` (the pairing path's discovery, so a page served by Volumio's `:3000` reaches it through the plugin's same-host CORS rule). `credentials: "omit"`, `redirect: "error"`.

### 12.4 Client (`frontend/src`)
- Each tap gets a fresh id; a request that may not have reached the device (network error, per-try timeout, 5xx other than `device_refused`, 503) is retried **with the same body (same id)**: up to 3 tries within 8 s, each try bounded at 2.5 s, 250 ms apart. 400 / 403 / 404 / 413 / 415 (not delivered), 401 (sign-in), 429 (limited) and `device_refused` are final. No answer after the tries → `unknown` (toast "Your player didn't answer. Check what's playing.", waiting taps dropped, state requested).
- The answer's `state` is shown at once (it does not change the socket's stale / verification marks). `stale`, `unchanged` and `timeout` are silent; `refused` shows "Couldn't reach your player.".
- **One browser rule:** a seek tapped while a next / prev from this page is waiting or in flight is dropped (no request, no toast). Otherwise the seek carries the shown track as `at` and the device decides.
- Removed: the transition epoch, `verifiedEpoch`, the state-request bookkeeping, the refresh barrier, per-seek verification (§11.5–11.7) and the adapter's stale-seek block (the player bar's progress bar stays inert while "Updating…", T10's UI). Kept: one tap in flight, ordered queue, same-kind replacement, 5 s wait limit, 401 / 429 drop the waiting taps, T7, the P2 fix, value validation, drop-resync and the round-4 volume drag behaviour.
- Play from queue / replace-and-play / play playlist stay on the socket (not routed through the tap endpoint); the device's `at` check covers a seek after them.

### 12.5 Tests (scratch harness `C:\dev\t70t-harness`; plugin tests in the repo)
- `tests/plugin/tap-command.test.mjs` (11, no dependencies): repeat id runs once (sequential and concurrent), FIFO order, next waits for the track change (Volumio model answers at once, moves 1.5 s later), no-op next → `unchanged`, prev restart → `unchanged` at once, stuck → `timeout` at 4 s, seek `at` match / mismatch (`stale`, no call) / past the end, bad bodies → 400 with no call, the model case (two Nexts then a seek tapped on the shown track → exactly two track changes, the seek `stale`; a seek on the new track runs), id bound / expiry, rejection → `refused`.
- `tests/plugin/p1-host.test.mjs` (+6): `/api/tap` Host 403, 415, 400, 200 + repeat id, the pluginEndpoint method, `onStart` / `onStop` registration.
- Harness: `t70t-tap-unit.mjs` rewritten for the round-5 wire format (W-T1/3/5/6/8 and new W-T28–31: retry reuses the id, seek dropped during a pending next, answer state rendered, LAN discovery failure); `t70w-wake-unit.mjs` W5a/W5d/R6 follow the new seek behaviour; `t70t-worker-http.mjs` (T-W1 forwards only `{endpoint, data: <validated tap>}`, T-W5 new bad bodies, T-W7 mismatched id / unknown outcome not trusted, T-W8 aligned to the local limiter's epoch-fixed 10 s window, which removes the round-4 flake deterministically); `fake-volumio.mjs` runs the real `plugin/tap-command.js` over a Volumio router model; BRT4 (answers lost: 3 tries of one id, device runs once), new BRT7 (late answer: the retry gets it, runs once), LBRT1/2 (LAN `/api/tap`).

### 12.6 Round 6 (round-5 re-reviews of `39ecb6a` / `e95bf82`: codex code HOLD, codex security HOLD, GLM OK)
1. **Device queue admission.** Pending ids (queued or running) live in their own map and are never evicted: a repeat of a pending id always joins it. Finished answers stay in the 512-entry LRU; a hit moves the entry to the end with a fresh time, so expiry pruning in insertion order can't skip expired entries behind it. At most 16 taps pending: the 17th is answered `refused` with `reason: "overloaded"` and is neither queued nor remembered (a later retry may be admitted; nothing ran). A queued tap that waited more than 8 s to start is answered `expired` and never runs (remembered, so its retries stay `expired`).
2. **`litgui-tap` reserved.** The Worker's generic `POST /api/v1/pluginEndpoint` pass-through now reads the (already bounded) body as one UTF-8 JSON object, refuses `endpoint: "litgui-tap"` with 403 `reserved_endpoint` before forwarding, and does not forward a body it can't read that way (400) or a non-UTF-8 `charset` (415), so the device can't read a body differently from the Worker. Cloud taps therefore only go through `POST /__litgui/cmd` and always charge `TAP_LIMITER`.
3. **One 4 s deadline per command.** It covers the Volumio call and, for next / prev, the track-change wait. A call that has not settled by the deadline → `timeout` (never `unchanged`); the queue moves on, the call itself is not cancelled.
4. **Quick double Previous.** Volumio's `previous()` while playing (not volatile) restarts the track with `seek(0)` unless a Previous came in the last 3 s (`previousTrackonPrev`, set by `startTimerForPreviousTrack`, `statemachine.js:1563`) [V, read-only on `.26`]. The plugin reads that condition before the call (`router.prevRestarts()`: `currentStatus === "play" && !isVolatile && !previousTrackonPrev`); when it holds, the restart is `ok` as soon as the call returns, so a second Previous within Volumio's 3 s window goes back a track. Otherwise next / prev wait for another track as before.
5. **Tap answers never overwrite newer socket state.** The adapter counts pushStates; a tap answer's `state` is shown only if no pushState arrived since the tap was sent.
6. **LAN discovery inside the try deadline.** Each try's AbortController starts before the `cloud-config.json` discovery and its signal goes to both fetches; a stalled discovery ends with the try (all tries → `not_delivered` within 8 s) and the next tap proceeds.
7. **Tracks without a queue index.** `at.position` is the queue index or `null`; `at.uri` must be non-empty (a seek with no uri is dropped by the client). The device compares the uri, and the position only when both sides have one.
8. **Small:** Express JSON body limit 4 KiB (413 beyond; it covers `/api/tap`). Volumio's "No valid Plugin REST Endpoint" (no plugin answers `litgui-tap`) → Worker 502 `plugin_outdated` (LAN: 404 from an older plugin) → toast "Update the LitGUI plugin on your player"; the waiting taps are dropped. Device outcomes gain `expired` (silent, the controls resync like a dropped tap); a `reason` from the plugin (`[a-z_]{1,32}`) passes through the Worker.
- Tests: plugin unit +7 (pending never evicted under a 600-id burst, 17th pending refused, expiry at 8 s, TTL prune after hits, unsettled call → timeout at 4 s and the queue continues, double Previous from 0.5 s → previous track, seek without a queue index); p1-host +1 (413 over 4 KiB); tap unit W-T32–36 (push after send wins, stalled discovery, position null, expired, plugin_outdated); Worker T-W10 (reserved endpoint, escaped name, limiter not charged, unreadable body, charset, control) and T-W1/5/7 additions; BRT8 (plugin_outdated toast).

### 12.7 Round 7 (round-6 re-reviews of `ecdf969` / `e91f0c6`: codex code HOLD, codex security HOLD, GLM OK)
1. **Overload refusals are remembered.** `refused` / `overloaded` goes into the finished-answer store like any outcome, so a late earlier attempt of that id gets the same refusal and never runs after the client was told "refused". The user re-taps (a new id).
2. **Previous restart is observed, not predicted.** Stock `statemachine.js` (`.26`, lines 1316–1333, 1563) restarts the track only while playing, when the active service implements `seek`, and when no Previous came in the last 3 s; on that branch it sets `previousTrackonPrev = true` inside the synchronous `previous()` call [V, read-only]. The plugin reads that latch before and after the call (`router.prevLatch()`); off → on = Volumio restarted the track → `ok` at once. Any other case (a service without `seek`, latch already on, not playing) waits for the track change.
3. **FIFO is effect order.** The caller still hears back within the 4 s deadline (`timeout`), but the next command starts only once the timed-out Volumio call has settled, with a hard 30 s cap after which the queue releases and logs a warning. Queued taps keep their 8 s start expiry, so a hung player answers `expired` instead of applying effects out of order.
4. **Canonical forward.** The generic pluginEndpoint pass-through forwards `JSON.stringify` of the object it validated, with its own `Content-Type: application/json; charset=utf-8`; never the original bytes or header.
5. **Only accepted socket updates count against a tap answer.** The pushState counter moves only for updates the adapter accepts as fresh (not frames buffered before the wake probe's pong). If a device answer has no state and no fresh update arrived, the adapter asks for state.
- Harness (not product): BR5's failures were the local D1 file shared by two workerd runtimes (wrangler dev Worker and pages dev); workerd's SQLite has no busy handler, so a query in one while the other writes fails ("internal error", Pages 503). The browser proxy now keeps requests to the two backends from overlapping (2 s cap).
- Tests: plugin unit +4 (remembered overload, Previous without seek, Previous with an armed latch / double Previous, effect order across a 6 s hang) and the unsettled-call case extended to the 30 s release; p1-host +2 against a model of stock `previous()`; tap unit W-T37 (a buffered wake push does not suppress the answer's state); Worker T-W11 (canonical body and Content-Type under quoted / repeated charset parameters).

### 12.8 Round 8 (round-7 re-reviews of `b60a2b6` / `ef61b6e`: codex code HOLD, codex security HOLD, GLM OK; plugin only)
1. **Queue semantics: a command holds the queue until its effect resolved.** The caller's answer is unchanged (within the 4 s deadline: ok / unchanged / timeout / …). The next command starts only once the current one resolved: its Volumio call settled and, for next / prev (stock `volumioNext()` / `volumioPrevious()` return `undefined` at once and the stop → play chain moves the track later), the transition resolved: the track identity changed, or the player visibly reacted (status changed, or the position jumped back) and is in a steady status other than `stop` on the same track for 1 s. A Previous that Volumio turned into a restart (seek 0) resolves when its call settles. A hard 30 s cap releases the queue, logs a warning, and the first answer after it carries `reason: "after_uncertain"`.
2. **Retention guarantee.** Every terminal answer (executed outcomes, `expired`, `refused`/`overloaded`) is kept for at least 10 s after it was written: eviction (LRU, 512 entries, 10 min since last use) only takes answers older than that. New ids are admitted only while (answers written in the last 10 s) + pending < 512; otherwise the tap is answered `refused` / `reason: "busy"`: nothing ran, not remembered, so the same id may be admitted later. So within a client's 8 s retry budget a retry always finds the original answer (or joins the pending tap).
3. **Expiry timing.** Each queued tap has its own timer: not started 7 s after admission → `expired` (never runs; remembered), whatever the head of the queue is doing, so the client (8 s budget) always gets an answer before giving up.
4. **Previous latch read inside the call.** `router.prevObserved()` (index.js) reads `stateMachine.previousTrackonPrev`, calls `volumioPrevious()`, and reads the latch again in one synchronous block, then the handler awaits any returned promise; restart = off → on across those two reads only.
- Tests: plugin unit +5 (Play queued at 1 s behind a Next that moves the track at 6 s takes effect after the change; a Next that never moves holds the queue to the cap, the queued tap expires at 7 s, the next answer is after_uncertain; stop → play back on the same track releases without the cap; expired at 7 s behind a 30 s hang; 600 overload refusals in 2 s evict neither an earlier refusal nor an executed id, then busy); p1-host +1 (another client's Previous arming the latch while ours is pending is not a restart).

### 12.9 Round 9 (round-8 re-reviews of `79390de`: codex code HOLD, codex security HOLD, GLM OK with one Low)
1. **The transition watch releases only on a valid, settled transition.** A state read that throws or gives no usable status is unknown and is retried; it never counts as another track. A next / prev resolves when the player reacted (another track, another status, or the position jumped back) and has since held a settled status (`play` / `pause`, or `stop` if it was stopped before the command) for 1 s measured from the first reaction. Volumio moves the queue index before its play chain finishes, so a new index while `stop` mid-chain does not release.
2. **Known no-op branches** (stock `statemachine.js` on `.26`, read-only; `router.branchInfo()` reads `currentStatus`, `currentPosition`, the queue length, random / repeat / consume, volatile, UPnP and the consume service just before the call): Previous while stopped or playing (not the restart) at queue position 0 without random does nothing → `unchanged`, released at once; Next in UPnP mode only logs → same. Next on the last track without repeat / random / consume runs `stop()` and then a `play()` past the queue that rejects and resets the position to 0: the player ends stopped, so that branch resolves (answer `ok`) as soon as the state shows `stop`. Volatile and consume-service players are left to the watch.
3. **No reaction → released after 5 s** (valid reads, nothing changed: nothing is in flight). The 30 s cap stays for a reaction that started and never settled.
4. **Answers:** at the 4 s deadline an unresolved next / prev answers `timeout`; `unchanged` only when the device knows nothing happened (a no-op branch, or settled back on the same track); another track in a settled status answers `ok` at once (the queue still waits the 1 s).
5. **Absolute start deadline:** each queued tap stores admission + 7 s; the queue rechecks it before starting a command, besides the timer, so a late timer (a stalled event loop) can't let it start.
6. **`busy` is not final on the client:** retried with the same id within the 8 s budget, like a try that never reached the device; a budget that ends on `busy` reports the unknown outcome ("may not have run"), not a refusal. The device still doesn't remember `busy`.
7. The adapter keeps `reason` in its debug trace (`tap pause: ok (after_uncertain)`).
- Consequence of 3: a Next whose player shows nothing for 5 s and then moves the track (e.g. at 6 s) no longer holds the queue past 5 s; the round-8 test now moves the track at 4.5 s.
- Tests: plugin unit +5 (state read throws mid-transition; index moves while stopped mid-chain; Previous at 0 while stopped; Next ignored → released at ~5 s; late expiry timer → never starts) and the cap case reworked (a reaction stuck in `stop`); p1-host +1 (index.js branch fields); tap unit W-T38–40 (busy retried, budget ends on busy → unknown, after_uncertain traced).

### 12.10 Round 10 (round-9 re-reviews of `4c32ef7`: codex code HOLD, codex security HOLD, GLM OK; plugin only)
1. **Settle by the branch's expected end state.** `branchInfo()` (now also `repeatSingle`) classifies the branch before the call:
   - **starts playback** (Next from `play`; Next from `stop` with a following track, or repeat / random / consume; Previous from `play` that Volumio did not turn into a restart): the queue holds until a valid snapshot shows `play`, on another track when the branch moves to another queue entry (not repeat-single / random), held 1 s. A new queue index while still `stop` never settles it.
   - **ends stopped** (Next on the last track without repeat / random / consume): the caller still gets `ok` as soon as `stop` shows, but the queue holds until a valid snapshot shows `stop` with the queue position reset to 0 (Volumio's end-of-queue reset), held 1 s.
   - Restart Previous and the known no-ops are unchanged; anything else (pause, volatile / consume-service / UPnP players) keeps the round-9 rule. The 5 s no-reaction release and the 30 s cap apply to all.
2. **Stability window restarts after an unknown read.** The end state must be observed continuously for 1 s; a read that throws or has no status, or any departure from the end state, restarts the window, so time without observations never counts.
- Tests: plugin unit +3 (Next from `stop` with a slow stream start; last-track Next with a late position reset; reads failing 1.2 s mid-window).

### 12.11 Round 11 (round-10 re-reviews of `b5d0bff`: codex security OK, GLM OK, codex code HOLD on three Mediums; plugin only)
1. **One-entry queue with consume** wraps back to the same entry (Volumio's `getNextIndex()`: last track + consume → 0), like repeat: a Next there settles on `play` of the same track held 1 s.
2. **Baseline when the pre-tap state read fails:** `branchInfo()` (now also the current entry's `uri`, from `stateMachine.getTrack(currentPosition)`) gives the pre-call status, queue position and uri; without a uri the position alone is compared. The branch rules then apply as usual.
3. **Last-track Next from position 0 (a one-entry queue):** the end-of-queue reset can't show (the position is 0 before and after), and Volumio shows `stop` before its service stop completes (`stop()` sets `currentStatus` and pushes state first, then `serviceStop()`; `.26`, read-only), with no completion signal exposed. The caller still gets the early `ok`; the queue holds until `stop` at position 0 has been observed continuously for 5 s (the 30 s cap still applies).
4. **The 5 s no-reaction release counts valid reads only:** it needs 5 s of continuous valid snapshots with no reaction; an unknown read restarts that window.
- Tests: plugin unit +4 (one-entry consume Next then Pause; failed pre-tap read then Next to a new track; one-entry last-track Next with a 1.5 s service stop; read outage then two unchanged snapshots).

### 12.12 Round 12 (round-11 re-reviews of `4a7130c`: codex security OK, GLM OK, codex code HOLD on one Medium; plugin only)
- **The failed-read fallback is limited to queue-owned playback.** The `branchInfo()` baseline (round 11) applies only when playback belongs to the queue (not volatile / delegated: AirPlay, a UPnP renderer, a consume-service stream) and the baseline has an integer queue index; a snapshot is compared against it only when it has an integer queue index too, so a missing or `null` position never counts as a change; the uri is compared only when both the baseline and the snapshot have one (round 12b), otherwise the position alone. Otherwise there is no baseline: the round-9 rule (reaction + 1 s settle, 5 s of quiet valid reads, 30 s cap), and the caller gets `timeout` when unresolved at 4 s.
- Tests: plugin unit +2 (failed read during an AirPlay-like volatile stream: no change, `timeout`, released without the cap; an indexed baseline then `position: null`: no change); the round-11 one-entry last-track case now asserts ≥ 5 s of observed `stop` at 0 before the queued Play, and the outage case asserts the queue resumes 5 s after valid reads return.

## 13. T70-S: phone seek (Jon 2026-12-19: "build seek, keep double skip as is")

Seek was impossible on a phone: portrait uses the mini bar (display-only progress line), Now Playing had no progress control, and the full bar's `progress-track` was click-only. Double Next / Prev stays one skip per tap (T5).

- **One component, `<volumio-seek-bar>` (`components/seek-bar.js`)**, used by Now Playing (stacked: track on top, elapsed and total under it, 44 px touch target, all widths) and by the full bar (one row, 20 px hit area). The mini bar stays display-only.
- **Gesture:** pointer events (touch, pen, mouse). While the pointer is down only the thumb and the elapsed label move; pushed state does not. ONE `volumio-command` `seek` goes out on `pointerup`, to the released position; `pointercancel`, a lost pointer capture, Escape, `stale` or a track change (`track-key` = active device + uri + queue position, so an HA device switch counts) end the gesture with nothing sent. A tap is a drag of length zero. After the release the thumb stays at the sought position (and keeps running from it) until the device's next state, the failure or drop of that same seek (the panel hands the seek's tap outcome back to the bar that sent it; another seek's or tap's outcome does not touch it), or 13 s (the tap budget plus the longest queue wait, so a slow answer does not snap back and then jump). `touch-action: pan-y`: a vertical swipe starting on the bar scrolls the view (`pointercancel`, nothing sent); horizontal drags seek.
- **Keyboard:** `role="slider"` with `aria-valuemin/max/now/valuetext`; arrows move ±5 s on keydown (held keys repeat, UI only). The bar owns each arrow key from its keydown to its keyup, each with its own position (a fresh press starts from the position shown, a repeat steps from its own key's position), and ONE seek goes out per owned key's keyup, to that key's position (hold Right, press Up, release both: two seeks; blur cancels). The bar stops propagation of the keys it owns, including every repeat when Shift / Alt / Ctrl / Meta is pressed mid-hold; a press that starts with a modifier is left to the panel. The panel's window shortcuts skip a `defaultPrevented` key, so one press is one seek and never also a volume change or a skip. A cancelled key stays owned (its repeats do nothing) until its keyup.
- **Same path as before:** the event is the panel's existing `seek` command → `adapter.seek()` → the T70-T tap (HTTPS `/__litgui/cmd` in the cloud, `:7777/api/tap` on the LAN) with `at = {uri, position}` of the shown track, so the device's same-song guard applies unchanged. No new command, route, Worker or plugin change. T10 holds: the control is inert while "Updating…".
- **Hidden:** no duration (streams, radio) or not playing / paused: Now Playing renders nothing for it, the full bar keeps its (invisible) row so the bar does not change height.
- **Layout:** Now Playing scrolls instead of clipping on a short viewport (the empty "Nothing playing" view keeps its padding inside the height, so it never scrolls) and switches to cover-left / info-right under 520 px height; the desktop grid's `.center-zone` is pinned to the `1fr` column (with both side zones hidden it used to fall into the auto-sized first column and shrink to its content on a landscape phone).
- Tests (harness `C:\dev\t70s-harness`): `t70s-seek-unit` (real Chrome, real touch / mouse / keyboard input on the elements, 63 checks), `t70s-lan-browser` (LAN page at 412x900 with touch against the real plugin tap handler, 40 checks), `t70s-ha-browser` (HA adapter with a fake `hass` holding two players on the same track: device switch mid-gesture, desktop widths, empty view; 13 checks), `t70s-cloud-browser` BRS1/BRS2 (cloud shell through the Worker). WT8 / W4 of the existing tap and wake unit suites moved to the seek bar.
