# T72 — Plugin hardening design (P-1, L-6, R-a wrapper half, D-1, I-1)

Status: APPROVED by Jon 2026-12-16 with every recommendation in §7 (rulings and build deltas in §10). Built on `feat/T72-plugin-hardening` and `fix/T72-install-pin`.
Worktrees: `C:\dev\ha-volumio-ws-t72` on `feat/T72-plugin-hardening` @ `1c207b7`; `C:\dev\litgui-site-t72` on `fix/T72-install-pin` @ `6d3b245` (litgui-site `main`; re-cut per ruling 7).
Server contract read from `C:\dev\litgui-site-t69\functions\api\devices\{register,challenge,claim,token}.js` @ `2bd44cf`, plus `tunnel-auth-worker/worker.js` (sweep) and `schema.sql`.

Tags: **VERIFIED** = run or read this session; **[INFERENCE]** = not verified.

---

## 0. Facts from Step 0

### 0.1 What the wrapper sees from the server (T69 tip)
| Endpoint | Status codes the wrapper can see |
|---|---|
| `POST /api/devices/register` `{publicKey}` | 200 `{deviceId}` (server-minted `randomUUID`); 400 bad JSON / key not 43-char b64url; 500 insert fault; 429 from the limiter (5/min IP) or the WAF rule (20 req/10 s); 503 limiter D1 failure (L-1 fails closed). |
| `POST /api/devices/challenge` `{deviceId}` | 200 `{challenge}` (32 B, 120 s TTL, no existence check); 400; 500; 429; 503. |
| `POST /api/devices/claim` | 200 `{deviceId,name,hostname}`; 400 for every auth failure (uniform: code, unverified owner, missing staged key, signature, challenge, lost race); 429; 503. |
| `POST /api/devices/token` | 200 `{tunnelToken,name,connEpoch}`; 401 uniform (no row, NULL key, bad signature, stale or replayed challenge); 503 authed but `tunnel_token` NULL; 400 shape; 429; 503 limiter. |

- Schema: `device_keys(device_id PK, public_key NOT NULL, registered_at)`; `devices.public_key TEXT` and `devices.conn_epoch INTEGER NOT NULL DEFAULT 0`. **No UNIQUE constraint on `public_key` in either table** (VERIFIED, `schema.sql`).
- Revoke = `DELETE FROM devices … RETURNING tunnel_id` (`[id].js`) → next token fetch hits "no row" → 401.
- Sweep (`worker.js` `sweepStaleKeys`): unclaimed `device_keys` rows older than **7 days** (`STALE_KEY_MS`) are deleted when `DRY_RUN="0"`. QUICKREF says the sweep is armed (T58a); the live `DRY_RUN` value was not checked (dashboard) **[INFERENCE: live]**.
- A 401 can be spurious: a challenge consumed late (>120 s) or replayed also returns 401. This is why D-1 asks for a second fresh challenge.

### 0.2 Plugin layout (VERIFIED)
- `/var/lib/litgui-tunnel/` (0700, `litgui-tunnel`): `device.key` (0600), `api-base` (root 0644), `device-id`, `claimed`, `has-fetched`, `bin/cloudflared`.
- `/var/lib/litgui-pair/code`: drop file (volumio writes, wrapper consumes).
- `/run/litgui-tunnel/status.json`: the status file `/api/cloud` returns as-is (`RuntimeDirectoryPreserve=yes` is already in the source unit, commit `1985652`).
- The unit is generated inline by `plugin/install.sh` §5 (`Restart=on-failure`, `RestartSec=10`, `MemoryDenyWriteExecute=yes`, default `KillMode=control-group`). No separate unit file in the repo.
- `plugin/install.sh` is fully offline. **The cloudflared download and its arm64-only pin are in `litgui-tunnel-wrapper.sh`** (`CF_URL=…cloudflared-linux-arm64`, line 22), not in `install.sh`.

### 0.3 Root one-liner `litgui-site/install.sh` (VERIFIED)
- `main` blob `6f4af74` vs `feat/T57-website` blob `cd9abd1`: the only difference is line 9, `miniunzip -x -o` (T62, `18a6950`) vs `unzip -o`. `feat/T57-website` forked at `5767d85`, before T62, and never touched `install.sh`.
- Both versions: `curl -sSL` (no `-f`) of `releases/latest/download/litgui-volumio-plugin.zip` to the fixed path `/tmp/litgui.zip`, extract, then `npm install --production`. No integrity check.
- Current latest release `plugin-v0.1.1`: asset `litgui-volumio-plugin.zip`, 72483 B, GitHub digest `sha256:9217e8a432c20eca2ac1bdc9c6cf36313c8f1a40b2e65038bd72e70beab38623`, matching a local `sha256sum` of the download (VERIFIED). The zip has no `package-lock.json`, so `npm install` resolves `express ^4.18.2` / `kew ^0.7.0` at install time.
- The one-liner never runs the plugin's `install.sh`, so it does not create the `litgui-tunnel` user, key, wrapper or unit. **[INFERENCE from code; not device-verified]**

### 0.4 How the plugin is tested today
- No automated plugin tests exist in the repo (`git ls-files`: none). `frontend/t56-harness.html` (untracked, main clone) is a browser harness for CloudAdapter and does not cover the plugin.
- Prior verification was manual on .26 over SSH. Device writes need Jon.
- This workstation can run the wrapper's primitives in Git Bash (`C:\Program Files\Git\bin\bash.exe`, bash 5.3): `openssl genpkey ed25519` + `pkeyutl -sign -rawin` gives a 64-byte signature, `basenc --base64url` works, `sha256sum`, mingw `curl` 8.18, GNU `sed` (all VERIFIED). Node 24 is available for a stub API. No WSL or Docker.

### 0.5 Bugs found during Step 0 (VERIFIED unless tagged)
1. **L-6 is a live breakage.** A device name containing `"` (e.g. `Living "Room"`) makes `status.json` invalid JSON (reproduced in Git Bash, checked with `JSON.parse`). `/api/cloud` then reports `unavailable` and the panel shows "Cloud service not running" on a working tunnel. The writes are also non-atomic (`>` truncates, then writes).
2. **Stale staged key.** The wrapper registers once, at first launch, and reuses `device-id` forever. If the device is not paired within 7 days, the sweep deletes its staged key, and every later claim fails with the uniform 400. Reinstalling does not fix it because `device-id` survives in `/var/lib`. D-1's "re-register right before each claim" fixes this.
3. **No curl timeouts** in `api_post`. A hung request stalls the whole supervise loop: the 15-min recheck, the epoch check and cloudflared liveness detection all wait.
4. **cloudflared's graceful-shutdown period defaults to 30 s** (`--grace-period`, env `TUNNEL_GRACE_PERIOD`; a second SIGTERM cuts it short; read from the cloudflared `2026.6.1` source). One SIGTERM keeps in-flight websockets alive up to 30 s, which delays both revoke and R-a.

---

## 1. P-1 — `/api/pair` Host allowlist + 415 (`plugin/index.js`)

### Change
- New function `hostAllowed(hostHeader)` in `index.js`:
  - Lowercase, trim. Empty/missing → false.
  - `[v6]` or `[v6]:port` → `net.isIPv6(inner)`. Otherwise `^([^:]+)(:\d+)?$` → name.
  - Allow iff `net.isIPv4(name)` (dotted-quad only), or `name === "localhost"`, or `name === os.hostname().toLowerCase()`, or `name === os.hostname().toLowerCase() + ".local"`. Read `os.hostname()` per request so a hostname changed in Volumio settings takes effect without a plugin restart.
  - Exact match only: no suffix match, no trailing-dot normalisation (`volumio.local.` → 403).
- Middleware `requireLocalHost`: `403 {"error":"forbidden host"}` when not allowed. Mounted **first** on its scope, before `express.json()` and the CORS middleware, so a rebinding request gets the 403 before any body parse or CORS reflection. The scope depends on the OPEN ruling below.
- In `POST /api/pair`, before the existing code checks: `if (!req.is('application/json')) return 415 {"error":"content-type must be application/json"}`. `req.is` accepts `application/json; charset=utf-8` and rejects a missing Content-Type.
- Order: Host → 403, then 415, then the existing 400/409/500/200.
- Update the CORS comment ("this never 403s") to match.

### OPEN: does `GET /api/cloud` get the same check?
| Rank | Option | Tradeoff |
|---|---|---|
| **1 (recommended)** | Guard the whole `/api` router (`pair`, `cloud`, `unpair`) with one middleware. | One rule, nothing on `/api` readable via DNS rebinding. `/api/cloud` returns `deviceId` (the tunnel hostname, auth-gated but a target) and the owner-chosen device name (possible PII). Cost: router-DNS users (`volumio.lan`) see "Cloud service not running", because the adapter collapses a 403 to `unavailable`. They already cannot pair under the ruled cost, so the UI stays consistent. A clearer label is a T70 panel change. |
| 2 | Guard only `/api/pair`. | `volumio.lan` users keep the status display but get a pair box that always 403s. The status JSON stays readable via rebinding. |

### Tests (`tests/plugin/p1-host.test.mjs`, `node --test`)
- Copy `plugin/` to a temp dir first, because `_startExpress` writes `ui/cloud-config.json`. Install `express@4` + `kew` into a temp prefix and run with `NODE_PATH`. Instantiate the controller with a fake context (logger, `coreCommand` stub), set `port` to a free port, call `_startExpress`.
- Host cases, 403 expected: `volumio.lan`, `evil.example`, `<h>.local.evil.example`, `x.<h>.local`, `localhost.`, missing Host, `[::1` (malformed).
- Host cases, pass expected: `192.168.0.26:7777`, `[fe80::1]:7777`, `localhost`, `<h>`, `<h>.local`, `<H>.LOCAL` (case). "Pass" means the request reaches the route; on Windows the status file is absent, so a pass shows as 409 `unavailable` without touching `/var/lib`.
- Content-Type cases with an allowed Host: `text/plain` → 415; `application/x-www-form-urlencoded` → 415; none → 415; `application/json; charset=utf-8` → passes to 409. A bad Host with `text/plain` → 403 (precedence).
- `/api/cloud` follows the ruled scope. With option 1, `volumio.lan` → 403 and `localhost` → 200 `unavailable`.

---

## 2. L-6 — JSON-safe `status_write` (`plugin/litgui-tunnel-wrapper.sh` ≈35)

### Change
- `json_escape()` in pure bash: delete C0 controls except `\t\n\r` (`tr -d '\000-\010\013\014\016-\037'`), then escape `\` → `\\`, `"` → `\"`, newline → `\n`, CR → `\r`, tab → `\t`. Used for `state` and `detail`.
- `deviceId`: written only if it matches the anchored UUID regex, otherwise `""`.
- `name` passes through in its JSON-escaped form. A new `json_str_field` extracts the string literal escape-aware: `sed -n 's/.*"KEY":"\(\([^"\\]\|\\.\)*\)".*/\1/p'` (prototype VERIFIED in GNU sed: `Living \"Room\"` and `a\\b` are extracted intact, and an injected `x\",\"connEpoch\":99` stays inside the name). The extracted literal is validated against `^([^"\\[:cntrl:]]|\\["\\/bfnrt]|\\u[0-9a-fA-F]{4})*$` and set to `""` on failure. That makes it valid JSON string content as-is: lossless, no bash `\u` decoding needed.
- `json_field_text` is removed (its only caller is `name`). `json_field` (quoted, space-stripped) stays for `deviceId`, `challenge` and `tunnelToken` (base64url/UUID, no escapes possible).
- Atomic write: `printf … > "$RUN_DIR/.status.json.$$"` then `mv -f` onto `status.json` (same tmpfs dir; `index.js` never reads a half-written file). Still never fatal.

### Tests (wrapper harness, §6)
- Names: `Living "Room"`, `a\b`, a trailing `\`, `x","state":"running`, `\u00e9`, `\n`, a 200-char string. Each must give a `status.json` that `JSON.parse` accepts, with the name decoding back to the input and `state` not overridden.
- A non-UUID deviceId is written as `""`. A detail with quotes, backslashes or control bytes produces valid JSON.

---

## 3. R-a wrapper half — `connEpoch` restart

### Contract (T69, fixed)
200 `{tunnelToken,name,connEpoch}`. `connEpoch` is a JSON integer ≥ 0, opaque, compared for inequality only. Remember it on the first 200; on a recheck 200 with a different value, restart cloudflared with that response's `tunnelToken`; absent = no action. 401/503 unchanged.

### Change
- `json_int_field KEY`: `tr -d ' \n\r\t' | sed -n 's/.*"KEY":\([0-9]\{1,\}\)[,}].*/\1/p'`. Digits only, followed by `,` or `}`, so strings, negatives, floats and exponents give empty = absent (prototype VERIFIED: `"5"`, `-1` and a missing field all give empty). Values are compared as strings, so there is no integer overflow.
- State is `CONN_EPOCH` in memory only. After a process restart cloudflared starts fresh anyway, so the first 200 re-baselines.
- Rule on every 200:

  | Current value | Remembered | Action |
  |---|---|---|
  | absent | any | no action |
  | present | empty | remember it, no restart |
  | present, differs | present | restart, then remember |

- `restart_tunnel TOKEN`: `kill -TERM $CF_PID`; wait up to 10 s, then `kill -KILL`; `wait`; start a new child; set `CF_PID=$!` **before** the liveness loop resumes. The child runs with `TUNNEL_GRACE_PERIOD=5s` (applies to every stop path: R-a, revoke, systemd stop). Old and new never overlap: old sockets are severed before the new connector registers.
- Update `DEVICE_NAME` and `status.json` from the same response.

### OPEN: poll mechanics, and how the restart avoids racing an in-flight token fetch
- **Single control loop, no concurrency.** The wrapper is one bash process. cloudflared never fetches tokens, and the recheck (challenge → token → epoch compare → restart) runs to completion inside one loop iteration before the liveness checks resume. No second fetch can be in flight during a restart, by construction. The remaining edges:
  - `CF_PID` is swapped only after the old child is reaped, and the TERM trap expands `$CF_PID` at trap time.
  - A TERM that lands between kill and respawn exits cleanly. systemd's `control-group` kill reaps any straggler.
  - A new child that dies immediately is caught by the next liveness tick → `exit 1` → systemd → full re-auth (current self-heal path).
- **Bounded HTTP.** `api_post` gets `--connect-timeout 10 --max-time 20` (two calls ≤ 40 s, well inside the 120 s challenge TTL), so a hung request can no longer stall the loop.
- **Deadline scheduling.** Replace the 180×`sleep 5` counter with `NEXT_POLL=$((SECONDS + RECHECK_INTERVAL))`, set at the start of each poll, so HTTP time does not drift the cadence. The 5 s liveness tick stays.
- **Inconclusive recheck** (503, network, challenge failure, other codes): the tunnel stays up (existing ruling) and the next poll is scheduled in 60 s instead of a full interval, so an outage does not push the epoch check out by another 15 min.
- **Worst-case latency** from logout to severed sockets ≈ `interval + 40 s HTTP + 10 s stop`.

| Rank | Interval | Tradeoff |
|---|---|---|
| **1 (recommended)** | `RECHECK_INTERVAL=840` (14 min) | Worst case ≈ 14 m 50 s, so the "within 15 minutes" copy is strictly true. About 7% more token polls (≈103/day/device), negligible against the WAF cap. |
| 2 | 900 as ruled | Worst case ≈ 15 m 50 s; the copy is off by under a minute. |

- **B-1 hook (for T71):** token responses are handled in one `handle_token_status` function used by the initial fetch and the recheck. B-1's distinct status becomes one new `case` arm there: stop tunnel, keep identity, keep polling. Until then, an unknown code during recheck keeps the tunnel up, and during the initial fetch it exits 1 (systemd retry every ≈10 s). If B-1's server side ships before the wrapper handles it, lapsed devices loop at that cadence. T71/T59 must ship both together.

### Tests (wrapper harness)
- Token sequence `200 e=0` → `200 e=0` → `200 e=1` → `200 (absent)` → `200 e=1`: exactly one restart, the new child's `TUNNEL_TOKEN` is the e=1 response's token, the PID changes, and liveness tracks the new PID.
- `e="1"`, `e=-1`, `e=1.5` and an injected name containing `\"connEpoch\":9`: no restart.
- First 200 without the field, later 200 with it: baseline set, no restart.
- A hung stub on recheck: curl gives up at max-time and the loop continues. A 503 on recheck: next poll at 60 s, tunnel stays up.
- TERM during supervise → child stopped, exit 0. Child self-exit → exit 1.

---

## 4. D-1 — re-register before claim; confirmed revoke returns to idle (wrapper only)

Ships in the same release as P-1 or after it, never before. Commit order puts P-1 first.

### OPEN: how "re-register with the same key" works when register is mint-only (T60 lock)
| Rank | Mechanism | Tradeoff |
|---|---|---|
| **1 (recommended)** | Same install-time public key, **new server-minted deviceId** each time. Before each claim attempt the wrapper POSTs `register {publicKey}` and writes the returned `deviceId` to `device-id`, then challenge → sign → claim. | Keeps the lock intact: the server always mints the id, the device supplies only its public key, and token fetch verifies against the bound key. No server change, because `public_key` has no UNIQUE constraint (VERIFIED). Failed attempts leave staged rows that the 7-day sweep removes. Residual: if identity is ever cleared while an old `devices` row is still bound (a false revoke), one key is bound to two rows; both belong to the same physical device. |
| 2 | New keypair per re-pair, generated by the wrapper. | Avoids one key on two rows, but contradicts the locked "install-time Ed25519 key". Needs a lock change. |
| 3 | Server-side signed re-bind endpoint (old key signs "move me"). | Changes the T60 contract and adds a litgui-site task. Escalation only. |

No escalation needed with option 1.

### Change (wrapper restructure)
The linear script becomes functions plus an outer loop. This is required for both D-1 and testability.

```
main:
  ensure_cloudflared
  load_api_base
  while :; do
    [claimed && device-id valid] || { clear_identity; claim_gate; }
    acquire_token    # returns 0 = token held; 2 = revoke confirmed (identity cleared)
    [ $? = 2 ] && continue
    supervise        # returns 2 = revoke confirmed; exits 1 on child death; exits 0 on TERM
  done
[[ "${BASH_SOURCE[0]}" == "$0" ]] && main "$@"
```

- **Launch no longer registers.** An unclaimed device makes zero network calls until a code arrives. This also removes today's `exit 1` restart loop when the device boots offline.
- **`claim_gate`**: status `idle`. When a code file appears: consume it, status `claiming`, then `register` → on 200 write `device-id`. Then `get_signed_challenge` → `claim`. 200 → `touch claimed`. Any failure → status `error "<step> failed HTTP n"`, existing backoff (5→60 s); the code is discarded as today. Each attempt costs register + challenge + claim = 3 requests, within the 5/min register cap at the 60 s backoff ceiling.
- **Revoke flow**, for a 401 when `has-fetched` exists, in both `acquire_token` and `supervise`:
  1. Kill cloudflared immediately: 401 is the locked kill-switch, fail closed. Status `revoked "verifying with server"`. The panel shows "Access revoked" with no pair input, and `index.js` 409s any code. Identity kept.
  2. After `REVOKE_CONFIRM_DELAY` (see table), get a **new** challenge and fetch again.
     - 401 → **confirmed**: `clear_identity` (rm `claimed`, then `has-fetched`, then `device-id`, in that order so a crash mid-way leaves "unclaimed", which re-registers anyway), status `idle "access revoked — enter a new pairing code"`, return 2 → claim gate.
     - 200 → spurious: restart cloudflared, status `running`, identity kept.
     - 503 → authed, so not revoked: back to the token loop.
     - Network, challenge failure or any other code → inconclusive: keep identity, tunnel stays down, retry confirmation on backoff (60 s cap).
- **401 before first fetch** (no `has-fetched`): unchanged, logged with a slow retry and never clears identity (T60 lock).
- Only the confirmed revoke 401 clears identity. 503, 429, network failures and the future B-1 status never do.
- Inconsistent local state (`claimed` present, `device-id` missing or not a UUID) is cleared to unclaimed at loop start. It cannot authenticate anyway; this is not a server signal.

| Rank | `REVOKE_CONFIRM_DELAY` | Tradeoff |
|---|---|---|
| **1 (recommended)** | 60 s | A server-side 401 blip shorter than a minute (bad deploy, transient D1 issue) cannot wipe every device's identity at once. A real revoke just waits 60 s longer before the device offers re-pairing; the tunnel is already down. |
| 2 | Immediate (≈1 s) | Fastest return to idle. A burst of spurious server 401s would clear identities fleet-wide, forcing every user to re-pair and orphaning their bound rows. |
| 3 | One full poll interval | Most conservative. Re-pairing is blocked for up to ≈14 min after a real revoke. |

### Tests (wrapper harness)
- Fresh device: no stub requests while idle. A dropped code produces register → challenge → claim (stub verifies the Ed25519 signature against the registered key) → token → child started.
- Claim fails (400), then a second code: the second register carries the same public key and receives a new deviceId; `device-id` is updated.
- Stale staged key (stub forgets the first registration): the re-register makes the next claim succeed.
- Supervise 401 → child killed, status `revoked`, files intact → confirm 200 → child restarted, identity intact.
- 401 then 401 → `claimed`, `has-fetched` and `device-id` removed; status `idle`; no further requests until a code is dropped.
- 401 then 503 / network / challenge-500 → identity intact, confirmation retried.
- Pre-first-fetch 401 → slow retry, never clears. 429 and other codes → never clear.
- Boot with `claimed` but no `device-id` → cleared to idle.

---

## 5. I-1 — pin version + sha256 in the root one-liner (`litgui-site/install.sh`)

### Change
```bash
PLUGIN_VERSION="0.1.1"
PLUGIN_SHA256="9217e8a432c20eca2ac1bdc9c6cf36313c8f1a40b2e65038bd72e70beab38623"
ZIP_URL="https://github.com/jonkatz1/ha-volumio-ws/releases/download/plugin-v${PLUGIN_VERSION}/litgui-volumio-plugin.zip"
```
- **Versioned URL, not `releases/latest`.** Publishing a new release can no longer break the one-liner before the pin moves, and the old pin keeps working until it does.
- `TMP_ZIP="$(mktemp)"` instead of the fixed `/tmp/litgui.zip`; `curl -fsSL` so HTTP errors fail.
- `echo "${PLUGIN_SHA256}  ${TMP_ZIP}" | sha256sum -c --status` **before** extraction; on mismatch: message, delete the temp file, `exit 1`, nothing written to `PLUGIN_DIR`.
- Extraction stays `miniunzip -x -o` (the T62 fix).
- Wrap the body in `main() { … }; main "$@"` so a truncated `curl | bash` download runs nothing. This is standard for piped installers.
- Pin the current release (v0.1.1) now; T59's plugin release moves it.

### OPEN: where the pins live
| Rank | Option | Tradeoff |
|---|---|---|
| **1 (recommended)** | Inline in `install.sh`. | The trust anchor is the script itself (litgui.com TLS + Pages). Tampering with a GitHub asset is caught. No parser needed. Cost: every plugin release needs a litgui-site commit + merge to `main`, which is a prod deploy needing Jon's approval. That coupling is the point of the ruling ("updating the pins is a release step"). |
| 2 | Manifest fetched from litgui.com (e.g. `/plugin-release.json`). | Same trust anchor, same deploy per release, plus a JSON parse in bash. No gain. |
| 3 | Manifest next to the zip on GitHub. | Same trust root as the zip, so it protects nothing. Reject. |

**Release step (to document in the exit summary):**
1. Build the zip and `gh release create plugin-vX.Y.Z … --latest` (the `latest` flag still matters for anyone using the old floating URL).
2. Read the digest: `gh api repos/jonkatz1/ha-volumio-ws/releases/tags/plugin-vX.Y.Z --jq '.assets[]|select(.name=="litgui-volumio-plugin.zip").digest'`. It must equal a local `sha256sum` of the built zip.
3. Edit the two pins, commit `T{N}: pin plugin vX.Y.Z`, Jon merges to `main`.
4. Never delete or replace a published asset that a pin references.

### OPEN: `main` vs `feat/T57-website` divergence
Simulated in a scratch clone (VERIFIED): a pin commit on top of `feat/T57-website` **conflicts on `install.sh` when merged into `main`**, both with and without cherry-picking `18a6950` first. Resolving it wrongly reintroduces `unzip`, which is absent on stock V4 and breaks installs. The same simulation shows the T59 stack merge also conflicts on `functions/api/_middleware.js` (T68 on `main`). That is outside T72; flagged for T59.

| Rank | Option | Tradeoff |
|---|---|---|
| **1 (recommended)** | Cut the I-1 branch from **`main`** (e.g. `fix/T72-install-pin`, like T62/T68). | Merges into `main` cleanly. At T59, `feat/T57-website` never touched `install.sh`, so the stack merge takes `main`'s pinned version with no conflict. Prod can be hardened before T59 (pinned to v0.1.1) with Jon's merge approval. Deviates from Step 0.1's base; the current `feat/T72-install-pin` worktree would be removed or re-pointed. |
| 2 | Keep the `feat/T57-website` base; cherry-pick `18a6950` first, then pin. | Matches Step 0.1. A guaranteed (simple) conflict at T59 with a regression risk if mis-resolved; prod stays unpinned until T59. |

### OPEN: is the cloudflared download in scope?
- The download is in the **wrapper**, not `plugin/install.sh`, and it is already version- and sha256-pinned. I-1 (integrity) does not apply to it.
- The gap is **architecture**. `package.json` declares `["armhf","amd64"]` but the wrapper pins only `linux-arm64`. On amd64 the binary cannot execute **[INFERENCE: exec format error]**, and the wrapper loops `exit 1` → restart. That is a functional T59/store blocker, not a security one.
- If folded in: an `uname -m` → asset/sha table in the wrapper (VERIFIED GitHub digests for 2026.6.1):

  | Arch | Asset | sha256 |
  |---|---|---|
  | arm64 | `cloudflared-linux-arm64` | `59816ce9b16db71f5bc2a86d59b3632a96c8c3ee934bde2bc8641ee83a6070eb` (= current pin) |
  | amd64 | `cloudflared-linux-amd64` | `5861a10a438fe8ddcfebb3b830f83966cbf193edafce0fe2eeb198fbae1f7a22` |
  | armhf | `cloudflared-linux-armhf` | `c742494eb1f90f6d43bbb07ef660e565e0baae15e49e4041626ac4d413d39072` |
  | arm | `cloudflared-linux-arm` | `c07674eb6e13172d031e3ddc55c8817ed2a36ce00b0d42693e178c4317f9c1b8` |

  Unknown arch → status `error "unsupported architecture"`, `exit 0`.

| Rank | Option | Tradeoff |
|---|---|---|
| **1 (recommended)** | Fold the arch table into T72 as a scope add (wrapper only, ≈20 lines, same file already under edit). | Removes a known T59/store blocker. Choosing armhf vs arm on 32-bit Pi needs a device check; amd64 has no test device here. |
| 2 | Separate task. | Keeps T72 to the audit items; the blocker stays open. |

### Residuals (not T72 scope; for T59)
- The zip pin does not cover npm dependencies (no lockfile; `npm install` resolves ranges at install time).
- The one-liner does not provision the cloud stack (§0.3). T59 must decide whether it runs the plugin's `install.sh` as root (`sudo`; volumio has NOPASSWD sudo, H-1) or whether cloud is store-channel only. If root, the zip pin becomes the gate for root-executed code.

### Tests (I-1)
- `bash -n`.
- Scratch copy with `PLUGIN_DIR` pointed at a temp dir and `miniunzip`/`npm` shimmed. Correct pin → extraction runs. One hex digit changed → exit ≠ 0, the extractor never called, temp file removed. Bogus version (404) → `curl -f` fails, exit ≠ 0.
- A truncated script (first N lines only) executes nothing.
- Jon on .26 (stock V4): one-liner from the branch's Pages preview URL completes; a mismatched pin aborts.

---

## 6. Local test path (no device)

- **Location:** `tests/plugin/` at the repo root, outside `plugin/`, so it never ships in the release zip or the store package.
- **Wrapper testability:** the restructure (§4) ends in `[[ "${BASH_SOURCE[0]}" == "$0" ]] && main "$@"`. The test driver sources the real wrapper, then overrides plain variables (`STATE_DIR`, `PAIR_DIR`, `RUN_DIR`, `CF_BIN`, `RECHECK_INTERVAL`, `REVOKE_CONFIRM_DELAY`) and shadows `sleep` and `verify` with shell functions. No env-var overrides are added to the production script.
- **`tests/plugin/stub-api.mjs`** (Node built-ins only): implements register/challenge/claim/token with real Ed25519 verification (`crypto.verify`) against the registered or bound key. Per-scenario scripted responses (status, body, delay/hang), a request log (JSON lines), and a control endpoint to "forget" staged keys or revoke a device.
- **Fake cloudflared** (`tests/plugin/fake-cloudflared`): logs `start pid TUNNEL_TOKEN TUNNEL_GRACE_PERIOD`, loops until TERM, logs `stop`.
- **`tests/plugin/wrapper.test.sh`**: runs each §2–§4 scenario in a fresh temp dir. Asserts on the stub log, the fake-cloudflared log, the state files and `status.json` (validated with `node -e JSON.parse`). Run with `"C:\Program Files\Git\bin\bash.exe" tests/plugin/wrapper.test.sh`.
- **[INFERENCE]** MSYS job control (`&`, `kill -0`, `wait`, traps) is adequate for these scenarios; to confirm when the harness is first run. Bookworm bash 5.2 vs Git Bash 5.3 differences are covered by the .26 pass.
- **Device pass (Jon, .26):** deploy branch build → pair → logout on site → tunnel restarts within 15 min (journal shows the epoch change); delete device on dashboard → `revoked` → `idle` within ≈60 s → re-pair with a new code; device name with `"` shows correctly; `curl -H 'Host: volumio.lan' :7777/api/pair` → 403; `text/plain` → 415.

---

## 7. Decisions for Jon
1. **P-1 scope:** guard all of `/api` (recommended) or `/api/pair` only.
2. **D-1 mechanism:** same public key + new server-minted deviceId per claim attempt (recommended; keeps the T60 lock).
3. **D-1 confirmation delay:** 60 s (recommended), immediate, or one poll interval. Tunnel killed on the first 401 in all cases.
4. **D-1 post-revoke state:** `revoked` while confirming, then `idle` with detail (recommended; no frontend change). The alternative is keeping `revoked` while awaiting a code, which needs a T70 panel change plus an `index.js` gate change.
5. **R-a interval:** 840 s (recommended; copy strictly true) or 900 s as ruled. Either way with curl timeouts, deadline scheduling, `TUNNEL_GRACE_PERIOD=5s` and a 60 s retry after an inconclusive recheck.
6. **I-1 pin location:** inline in `install.sh` with a versioned URL (recommended) or a litgui.com manifest.
7. **I-1 branch base:** re-cut from `main` as `fix/T72-install-pin` (recommended; clean merge, can harden prod before T59 with Jon's merge approval) or keep the `feat/T57-website` base and resolve the conflict at T59.
8. **cloudflared arch pin table:** fold into T72 (recommended) or a separate task.
9. **T59 (not T72):** whether the one-liner provisions the cloud stack (root `install.sh`), and whether to ship a lockfile for npm deps.

## 8. Commit plan (after approval)
ha-volumio-ws `feat/T72-plugin-hardening`, backups `*.bak-pre-t72` first:
1. `T72: P-1 Host allowlist + 415 on plugin /api` (+ `tests/plugin/p1-host.test.mjs`)
2. `T72: wrapper restructure into functions + main guard; test harness` (behaviour-preserving, characterised by the harness)
3. `T72: L-6 JSON-safe atomic status_write`
4. `T72: R-a connEpoch restart, bounded HTTP, deadline polling`
5. `T72: D-1 re-register before claim, confirmed revoke returns to idle`
6. (if approved) `T72: cloudflared per-arch pin table`

litgui-site (branch per decision 7): `T72: I-1 pin one-liner plugin version + sha256`.

## 9. Corrections to QUICKREF found in Step 0
- "T59 — install.sh: add RuntimeDirectoryPreserve=yes … source not yet updated" is stale: the source has it (`1985652`).
- The plugin file table says `install.sh` runs `npm install`; it doesn't since T61.
- The cloudflared arm64-only pin is in the wrapper, not `plugin/install.sh`.

## 10. Rulings (Jon, 2026-12-16) and build deltas
Rulings: §7 items 1–8 as recommended; item 7 = re-cut I-1 from litgui-site `main` as `fix/T72-install-pin`; item 8 = per-architecture table covering armhf, amd64 and arm64, failing closed on an unknown architecture; item 9 recorded for T59 (the one-liner runs the plugin's `install.sh` as root; ship an npm lockfile). Added scope from the T69 review: a claim 503 (fail-closed limiter) keeps the pairing code and retries with a fresh challenge after backoff.

Build deltas against §1–§8:
- **Claim retry is broader than the ruled 503 case.** The code is kept whenever the server never evaluated it: 000, 429 or 5xx at register, challenge or claim. Only a claim 4xx discards it. Kept codes are dropped after `PAIR_CODE_TTL` (900 s, the server's code lifetime). While retrying, the status is `claiming "server busy -- retrying"`.
- **No register at launch.** Idle makes zero network calls, as §4 proposed.
- **Boot repair.** `has-fetched` without `claimed` is removed, so a leftover flag cannot arm the kill-switch for the next identity.
- **Architecture mapping.** `armv6l` maps to cloudflared's `arm` asset (GOARM=5), because `armhf` is GOARM=7 and won't run on a Pi Zero/1 with an armhf userland. `armv8l` maps to `armhf`. The download is bounded to 600 s.
- **Revoke no longer exits.** A revoke returns to idle (`exit 0` is now reached only on TERM or an unsupported architecture); the unit comment in `plugin/install.sh` is updated. `Restart=on-failure` is unchanged.

## 11. Review fix round (2026-12-16; T72Review, T72SecCodex, T72SecGLM)
- **Ambiguous claim.** `claim.js` burns the code and binds the key before it provisions the tunnel, so a claim timeout or 5xx may hide a committed claim. The wrapper writes `claim-pending` before sending the claim. On 000 or 5xx it keeps the original deviceId and reconciles with an authenticated token fetch for that id: 200, or a 503 carrying `"bound":true`, means paired; 401 means not committed (the kept code is retried with a fresh register); anything else retries. No new id is minted while a claim is pending, and the marker survives restarts. It is abandoned after the 15-minute code TTL, leaving a pairable error state.
- **Server contract (for T69).** On `POST /api/devices/token`, the authenticated-but-unprovisioned 503 body adds `"bound": true`; no other 503 (middleware, limiter) carries it. Together with the consumeChallenge DB-error → 503 fix, this makes 401 mean "no binding" and 503+bound mean "bound". Without the field, a committed claim whose tunnel never provisions keeps reconciling until the TTL.
- **Monotonic clock.** Poll deadlines, the 60-second confirmation and the pairing-code age use `/proc/uptime` (`mono_now`), never `SECONDS` or wall time. Scheduling still counts from poll start.
- **T59: the pairing form is gone.** Everything below about `/api/pair` is history: install.sh (`link_player`, also `sudo litgui-link`) asks for the code in a terminal, as root, and writes the same tagged drop. The pairing dir is 2770 root:litgui-tunnel. The wrapper is unchanged.
- **No secrets in argv.** Request bodies go to curl on stdin (`--data-binary @-`). `/api/pair` writes the code through an O_EXCL temp file, forced to 0640, then renames it into place; `install.sh` makes the pairing dir 2770 volumio:litgui-tunnel (setgid).
- **Smaller wrapper fixes.**
  - A confirmation 200 without `connEpoch` keeps the remembered epoch.
  - TERM during a launch is deferred until `CF_PID` is captured.
  - An unknown architecture publishes the non-pairable state `unsupported`.
  - A failed download removes its temp file.
  - Logs carry the stage and HTTP status only, never response bodies.
  - cloudflared's sha256 is re-verified before every launch.
- **Root install.** `api-base` moved to root-owned `/etc/litgui-tunnel/`, with a one-time migration from the legacy file. On reinstall, root never chowns, chmods or writes through the service-writable state dir: a new key is generated in root-private staging and renamed in, symlinks are refused where directories are expected, and files are recreated by rename.
- **Express.** One authority parser serves both the Host guard and the CORS check, and the declared Content-Type header is checked directly.
- **One-liner.** The script ends with `{ main "$@"; }`, whose closing brace is the last byte.

## 12. Round 3: idempotent claim (2026-12-16; T72Review2, T72SecCodex2, T72SecGLM2)
Token-probe reconciliation was removed. A probe's 401 only describes the moment of the lookup, so it can arrive before an in-flight claim commits. The wrapper now retries the claim itself, for the same deviceId and code, until the server gives a terminal answer. The server contract is pending Jon's approval and is built by T69; the wrapper is built against a stub that implements it.

**Server contract, as the stub implements it**
- **C1, idempotent claim** (`POST /api/devices/claim`, request body unchanged).
  - Answers 200 `{"deviceId":"<uuid>","name":"<device name>","hostname":"<uuid>.<zone>"|null}` when the code is consumed *and* was consumed by this deviceId (the device row stores the claiming code's hash). The signature must verify against the bound `devices.public_key` over a fresh challenge consumed for that deviceId.
  - The body is the same as the original 200; `hostname` is the current tunnel hostname, or null if no tunnel exists yet.
  - This check runs before the expiry check and doesn't depend on the `pairing_codes` row, so it survives the code's TTL and the pairing-code sweep.
  - If this device loses the conditional burn to a concurrent request *from the same device*, the server re-reads the row and answers the same 200.
- **C2, terminal vs retryable 400s.**
  - 400 `{"error":"code_invalid"}` only when the code is unknown, expired and unused, or consumed by a different device. This includes losing the burn race to another device. Open: what an unverified owner should get (recommendation: `code_invalid`).
  - 400 `{"error":"auth_failed"}` when there's no staged or bound key for the deviceId, the signature is bad, or the challenge is unknown, expired or consumed. It is checked before code validity, so code validity is only revealed to a caller holding a registered key.
  - 429 and 503 keep their current bodies and stay retryable.
- **C3, re-provisioning.** A token fetch for a bound device whose tunnel is NULL, after the signature and challenge pass, re-attempts provisioning (rate-limited per device). Until the tunnel is ready it answers 503 `{"error":"Tunnel not provisioned","bound":true}`. `bound` is a top-level JSON boolean and must appear in no other response.
- **C4.** A consumeChallenge DB error throws, which the middleware maps to 503 `{"error":"Service temporarily unavailable"}` without `bound`; never 401.

**Wrapper behaviour**
- **Claim reconciliation.**
  - A new code registers once and gets a pending record (`claim-pending`) holding the deviceId, code, deadline (code arrival + 15 min) and an "outcome unknown" flag.
  - Claims are retried with a fresh challenge and capped backoff. On 200 the device is paired.
  - The claim is terminal only on 400 `code_invalid`, or on any 4xx other than 429 while no attempt's outcome has ever been unknown; that request didn't commit and no earlier one can have.
  - 429, 5xx and network errors retry. A 5xx or network error marks the outcome unknown; after that, other 400s also retry (today's server answers a replay of a committed claim with its uniform 400).
- **Persistent deadline.**
  - The record stores the boot id, an uptime deadline and a wall-clock deadline. On the same boot, the uptime deadline stands, so a restart never extends it.
  - After a reboot, the remaining time comes from the wall clock, clamped to 0…15 min (no RTC), and the record is rebased onto the new boot.
  - Backoff sleeps and each call's curl `--max-time` are capped to the remaining time.
  - At the deadline the device publishes `error "pairing not confirmed -- enter the code again or a new one"` and remembers the id and code. Re-entering the same code reuses that deviceId, so a claim that did commit resolves through C1.
- **Startup.** The service first publishes the non-pairable `starting` status (status.json survives restarts), then resumes any pending claim before anything pairable is shown.
- **has-fetched.** A token 200 sets `has-fetched` durably (file and directory fsynced) before any further request. A `bound` 503 never sets it. The waiting-tunnel state polls with backoff, never times out and never clears identity.
- **Top-level parsing.** `bound` and `error` are read by a top-level JSON parser (`json_top`). A nested, duplicated or quoted key never counts.
- **Install.** The api-base migration is gone: the value is the plugin-dir override if present, otherwise the prod default. Root never reads the legacy file, and its removal is best effort (a planted directory doesn't abort the install).
- **Smaller fixes.** Stale `.cf-download.*` files are removed before a download. `index.js` removes its temp file on any write, chmod, close or rename failure. The confirm_revoke log for a non-`bound` 503 now says "not authenticated -- inconclusive".
- **cloudflared re-verify.** The re-verify before launch narrows the swap window but doesn't close it. Closing it needs a root-published immutable copy; the `ExecStartPre=+` publisher remains a proposal.

## 13. Rounds 4-5: durable claim state, strict JSON, origin binding (2026-12-17)
§12's contract is superseded by the text below; its wrapper bullets stand except where changed here.

**Server contract, as built against the stub (T69 to implement; release gate N-9)**
- **Code normalisation.** One function, `N`, is used for the code lookup, the stored replay MAC and the presented replay MAC:
  - delete every character outside ASCII `[A-Za-z0-9]`, then uppercase ASCII `a-z`;
  - the result is valid iff it has 1-32 characters; an invalid result gets 400 `code_invalid` (after auth).
  - The plugin's `/api/pair` and the wrapper apply the same `N` before sending, so the server sees normalised text (`N` is idempotent). This replaces `claim.js`'s trim + uppercase.
- **Issuance (RULED, decision 9, 2026-12-17; §14).** The server never reissues a code text: every issued code is tombstoned (its row, or a hash of `N(code)`, is kept after use or expiry and checked when issuing). So (deviceId, code) identifies exactly one issuance, and finality below is scoped to that issuance.
  - *Alternative, if code texts must be reusable:* give each issuance an immutable random id, store it on the binding next to the MAC, return it in every claim response (200 and `code_invalid`), and have the wrapper replay a re-entered code only with the issuance id it already holds. The cost: a device whose first response was lost holds no issuance id, so it cannot recover by re-entering the code and must rely on retries within the deadline. Tombstoning keeps recovery by re-entry and needs no wire change.
- **Response bodies.** Claim 200: `{"deviceId":"<uuid>","name":"<name>","hostname":"<uuid>.<zone>"|null}`. `hostname` is null while no tunnel exists. Token 200: unchanged (`tunnelToken`, `name`, `connEpoch`).
- **429** is emitted only before the handler runs (the middleware limiter), never after code-dependent work or a commit. 429 and 503 keep their bodies and stay retryable.
- **Auth first (C2).**
  - The signature must verify over a fresh, unexpired (TTL 120 s), unconsumed challenge for the deviceId. The key is the bound `devices.public_key` if the device is bound, otherwise the staged key.
  - Any auth failure gives 400 `{"error":"auth_failed"}`, which is retryable. Nothing about the code is examined or revealed before auth passes.
- **Replay (C1).**
  - The binding stores `MAC = HMAC-SHA256(K_replay, "litgui-claim-replay-v1" || 0x00 || N(code))`.
  - `K_replay` is a dedicated secret (e.g. `CLAIM_REPLAY_SECRET`), not `JWT_SECRET`, which rotates at T59. The label domain-separates it from any other use.
  - The MAC is written in the SAME D1 batch as the bind, never in a separate statement.
  - A bound device presenting a code whose MAC matches gets the same 200. The replay is read-only and independent of the code row.
  - A bound device presenting any other code gets 400 `{"error":"code_invalid"}`.
- **Staged device, request start.** If the code is unknown, expired, consumed or tombstoned, its owner is unverified, or `N` is invalid: 400 `{"error":"code_invalid"}`, byte-identical in every case, no burn. Otherwise the request holds the issuance it read (row id).
- **Burn and bind (one batch, the only serialised step).**
  - `UPDATE pairing_codes SET claimed = 1, claimed_by = :deviceId WHERE id = :issuance AND claimed = 0 AND expires_at > :now AND <owner verified>`
    - `:issuance` is the row read at request start;
    - `:now` is bound at batch time;
    - the owner-verified predicate is evaluated in the statement.
  - The device bind (public key, user, name, replay MAC) is conditioned on that burn in the same batch, e.g. `INSERT … SELECT … FROM pairing_codes WHERE id = :issuance AND claimed_by = :deviceId`.
  - 0 rows burned: re-read. 200 only if `devices.id = :deviceId` is bound with `public_key` NOT NULL and its MAC equals `MAC(N(code))`; otherwise `code_invalid`.
- **Invariant (per issuance).**
  - When the claim handler answers a non-429 4xx other than 400 `auth_failed` for (deviceId, code):
    - no claim for that issuance by that deviceId has committed;
    - no request for it received up to that moment can still commit, because each request burns only the issuance it read at its start, under conditions evaluated at commit time. An issuance that was unknown, expired, consumed or tombstoned at the reject stays unclaimable.
  - Later requests, and a first issuance of a text that was unknown at the reject, are new attempts the wrapper never makes: it drops the deviceId.
  - Edge 4xx responses (WAF, 404, 413) carry no handler result. Before any unknown outcome the wrapper treats them as terminal (that request never reached the handler and nothing earlier is outstanding); after an unknown outcome it retries.
  - *Residual:* if owner verification can be lost and regained (an email change), a request held while verified can commit after a reject for "unverified". T69 either keeps verification monotonic for open issuances, or removes a never-fetched orphan binding (N-13) or documents that the owner deletes it.
- **Token, bound device without a tunnel (C3).**
  - A provisioning attempt happens only when the device's rate limit allows it. This needs a fenced lease shared by claim and token, a conditional `UPDATE … WHERE tunnel_id IS NULL`, and a fleet budget.
  - The response is 503 `{"error":"Tunnel not provisioned","bound":true}` + `Retry-After: <seconds>`. `bound` is a top-level JSON boolean and appears in no other response.
- **C4.** Any D1 error in claim or token, including consumeChallenge after signature verification and the claim batch, throws. The middleware answers 503 `{"error":"Service temporarily unavailable"}` with `Retry-After: 5` and no `bound`, never 400 or 401.

**Wrapper behaviour (changes from §12)**
- **One claim record** (`claim`), replaced atomically:
  - format: `v2 <pending|expired> <origin> <deviceId> <code> <boot> <uptime-dl> <wall-dl> <ambiguous> <inflight>`;
  - the code→deviceId mapping is never lost between pending and expired;
  - fields are bounded decimals (`0|[1-9][0-9]{0,11}`, flags 0/1); anything else is discarded as unreadable.
- **Ambiguity.**
  - `inflight=1` is fsynced before each `/claim` dispatch. If a record still has `inflight=1` on load, that becomes `ambiguous=1`.
  - A 429, or a challenge or signing failure before send, is a known non-commit and leaves ambiguity unchanged.
  - Ambiguity carries through restart, expiry and same-code re-entry.
- **Terminal rule.**
  - 400 with a top-level `error` of `code_invalid` is always terminal.
  - 400 `auth_failed` always retries.
  - Any other non-429 4xx is terminal only while `ambiguous=0`.
- **Reboot rebase.** The original wall deadline is kept; only the boot id and the uptime deadline change. A clock an hour behind, then synced, then another reboot ends at the original deadline.
- **pending_begin** checks every step (register, device-id publish, record write). On any failure it keeps the code, sends no `/claim`, reports `local storage error -- retrying` and retries.
- **Durable writes.**
  - Every state write goes temp file → fsync → `mv -fT` → fsync of the directory, and fsync failures propagate (there is no bare `sync` fallback).
  - device-id is durable before the claim is marked complete.
  - If has-fetched can't be made durable, the wrapper exits 1 without starting the tunnel.
- **Strict JSON.**
  - One POSIX-awk decoder (`json_parse`; no node, because `MemoryDenyWriteExecute`) rejects:
    - malformed input, trailing commas, mismatched containers, trailing data and control bytes;
    - invalid UTF-8 and lone surrogates;
    - depth over 32;
    - duplicate keys at any depth, counted after decoding escapes (so `"\u0065rror"` duplicates `"error"`).
  - It returns typed top-level values, and every extractor uses it, including the 200 paths. A body it rejects never counts as `code_invalid`.
- **Retry-After.** It is honoured on the `bound:true` 503 only, capped at 600 s, in every path that can receive it:
  - acquire: replaces the backoff;
  - revoke confirmation: waits before returning to the token loop;
  - supervise recheck: the next poll comes after `max(RECHECK_RETRY, Retry-After)`.
  Tunnel and identity decisions are unchanged. Long waits sleep in 5 s steps, so a stop is never delayed.
- **Origin binding.**
  - `api-origin` records the API base the identity, claim and queued code belong to.
  - If the base changes, the wrapper logs "API base changed" and clears identity and claim. It also deletes `/var/lib/litgui-pair/code`, durably, before the new origin is published; a code queued for the old base is never sent.
  - Upgrade (identity present, no `api-origin`): the identity is kept only if the pre-T72 state-dir `api-base` names the current base. Absent, a symlink, or different means the device starts unpaired, with a log line. The wrapper removes the legacy file afterwards; root (`install.sh`) no longer touches it.
- **N-6 (RULED, decision 5; built in round 6, §14 — this bullet is historical).** has-fetched is still armed only by a token 200. The ready patch: in `claim_succeeded`, after the claimed marker is written, add `durable_touch "$FETCHED_FLAG" || return 1`. The minimum alternative is to arm it in `acquire_token`'s retry arm when `TOKEN_BOUND=1`. Either way, `case_bound_wait_then_resolves` would need updating and a case added for bound 503 → revoke → confirm → idle.

**Wrapper behaviour (round 5)**
- **Claim 200.** Accepted only as the strict contracted object: `deviceId` equal to the pending id, `name` a string, `hostname` a string or null (other keys ignored). Any other 200 counts as an unknown outcome: the record is kept and the claim retried until the deadline, then a pairable error.
- **Bounded, byte-preserving capture.**
  - `api_post` receives the body into a private (0700) temp dir in the runtime dir.
  - The body is capped at 64 KiB while receiving: `--max-filesize` covers a declared length, and `head -c` covers a length-less stream.
  - The status code comes on stderr (`-w '%{stderr}%{http_code}'`, curl >= 7.63) and the headers from `-D` (Retry-After parsed from the last block, so no `%header{}`, which needs curl 7.84).
  - An oversized body, or one with any raw control byte other than TAB, LF or CR (NUL included), is never parsed or put in a variable. The response becomes 000, inconclusive (after a claim, that means an unknown outcome).
- **Numbers.** The decoder scans the whole number lexeme up to its delimiter, at any length within the body limit. Numeric bounds apply only where a field has one (connEpoch, 18 digits).
- **Finalisation.**
  - `claimed` contains the device-id it was published for. claim_succeeded writes device-id, then the marker, each durably, and only then retires the record.
  - If that fails, the record becomes `final`: no network, no expiry, no new code, just local retries until durable.
  - On load:
    - a marker naming the record's id finishes the interrupted finalisation;
    - any other marker next to a record is stale and is removed with has-fetched, and the record resumes;
    - without a record, the marker must name the loaded device-id (an empty pre-T72 marker is rebound), otherwise the device resets to unclaimed.
  - Record removals are fsynced.
- **Code drop.** The drop file is normalised with `N` as a whole (a file over 256 bytes is invalid, never truncated).

**Proposal (RULED, decision 10; built in round 6 — the final wire format is §14): signed transcript instead of per-environment keys.** The device would sign `"litgui-device-auth-v1" 0x00 origin 0x00 purpose 0x00 deviceId 0x00 challenge-bytes`:
- `origin` is the exact API base the wrapper uses;
- `purpose` is `claim` or `token`.

*Wrapper changes:* build the transcript into the temp file that get_signed_challenge already signs (same install-time key), and send `"sig":"v1"`.

*Server changes:*
- `device-auth.js` verifies over the transcript, using the endpoint's purpose and its own configured origin (an env value per environment that equals the device's api-base string exactly);
- claim and token pass `purpose`;
- v0 (a raw challenge) is accepted during rollout, then refused (globally, or per device once it has used v1).

A relay is blocked as soon as the wrapper is upgraded, even while the server still accepts v0. The device then signs only transcripts that name its own origin, so production rejects a signature collected by preview: the origin in the message is wrong for v1, and the signed bytes differ for v0.

*T60 lock impact:* none on identity. The same install-time key and mint-only registration stay; only the signed message changes. Per-environment keys would instead need one key per origin, which changes T60's "same install-time key".

## 14. Round 6: N-6, signed transcript v1, tombstones (2026-12-17; Jon decisions 5, 8-11)
Decisions 5, 9 and 10 are built; 8 and 11 were already built and have tests. Where §13's server text differs, this section replaces it.

**Wire format v1 (FINAL; T69 must match byte for byte; sent to the orchestrator 2026-12-17)**
- **Scope.** Applies to `POST /api/devices/claim` and `POST /api/devices/token`. `/challenge` and `/register` are unchanged.
- **Request.** The body gains one top-level JSON string member, `"sig":"v1"`. Member order is not significant:
  - claim: `{"code","deviceId","challenge","signature","sig":"v1"}`;
  - token: `{"deviceId","challenge","signature","sig":"v1"}`.
- **Signed message.** `M = "litgui-device-auth-v1" || 0x00 || origin || 0x00 || purpose || 0x00 || deviceId || 0x00 || challenge-bytes`. There are no length prefixes and nothing follows the challenge bytes. The fields:
  - `origin`: the server's configured per-environment value. It must equal the device's api-base (`/etc/litgui-tunnel/api-base` = `api-origin`) byte for byte: `https://` + host [+ `:` port], with no trailing slash and no path (install.sh accepts only `^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?$`). Neither side normalises case or anything else. Prod is `https://litgui.com`; preview is exactly the URL in .26's plugin-dir `api-base`. The server never derives it from the request's Host.
  - `purpose`: ASCII `claim` in the claim handler, `token` in the token handler. It is fixed by the endpoint and never read from the body.
  - `deviceId`: the request body's `deviceId` string, byte for byte (the 36-character lowercase UUID as minted).
  - `challenge-bytes`: the raw bytes the issued challenge encodes (base64url-decode of the exact `challenge` string; 32 bytes for T69's challenges), not the base64url text.
- **Signature.** Ed25519 (pure, RFC 8032) over `M` with the bound key, or the staged key for an unbound claim. Encoded base64url without padding (64 bytes, 86 characters). It uses the same install-time key; T60 identity is unchanged.
- **Version selection (server).**
  - `sig` absent: v0, a signature over `challenge-bytes` alone, accepted only while the server accepts v0.
  - `sig === "v1"`: v1, over `M`.
  - Any other value (including `"v0"`, null or a number): auth failure.
  - A v1 failure is an ordinary auth failure: claim 400 `{"error":"auth_failed"}`, token the uniform 401. Challenge TTL, single use, per-deviceId binding and the auth-first order are unchanged.
- **Rollout order.** An origin's server must verify v1 BEFORE any round-6 wrapper talks to it, and the wrapper never falls back to v0. Against a v0-only server:
  - a v1 claim fails (today's uniform 400, terminal on a first attempt);
  - a paired v1 device gets token 401s, which N-6 turns into a confirmed revoke that clears its identity.

  For .26, the preview origin runs T69 round 3 before the round-6 wrapper is copied. At T59, the server ships with or before the wrapper release.
- **Why it blocks the preview→prod relay.** A v1 proof names the origin it was made for. Prod rejects a proof collected by preview as v1 (wrong origin) and as v0 (the signed bytes are the transcript, not the bare challenge), even while prod still accepts v0.

**Wrapper (built)**
- **N-6.**
  - `claim_succeeded` writes device-id, then the claimed marker (holding the id), then `has-fetched`, each durably, and only then retires the claim record (`durable_touch "$FETCHED_FLAG" || return 1`; a failure enters the local-only `final` finalisation).
  - `acquire_token` also arms has-fetched on a `bound:true` 503. This covers a claimed marker without has-fetched, e.g. a claim 200 recovered by the token path or a pre-round-6 install; if that write can't be made durable, the wrapper exits 1. A non-bound 503 never arms it.
  - So a token 401 after any claim success goes through the two-401 confirmation and back to idle. A 401 while has-fetched is unarmed (no claim success known: a claimed marker from a pre-T72 install) stays `unauth`: slow retry, never clears identity. A pending claim never probes token.
- **v1 signing.**
  - `get_signed_challenge <purpose>` fetches the challenge; `sign_transcript <purpose>` builds `M` into a file in a private (0700) temp dir under the runtime dir: `printf 'litgui-device-auth-v1\000%s\000%s\000%s\000'` (a builtin, args never in argv) followed by `basenc -d` of the challenge. NUL bytes never pass through a shell variable.
  - The file is signed with `openssl pkeyutl -sign -rawin`. Any failure (unknown purpose, decode, sign, length ≠ 64) returns 1 with an empty signature, and nothing is sent (claim: a known non-commit, retried). Leftover `.sig.*` dirs are removed at start.
  - Claim and token bodies carry `"sig":"v1"`.

**Stub (tests/plugin/stub-api.mjs)**
- **v1 verification.** The origin is configurable (`/__ctl/auth {origin, v0}`; default `http://127.0.0.1:<port>`); v0 is refused by default and accepted with `STUB_ACCEPT_V0=1` or `{"v0":true}`. Any other `sig` value is refused.
- **Tombstones (decision 9).** Every issued text is tombstoned: `/__ctl/code` for a text issued before returns 409 `{"error":"tombstoned"}` and changes nothing. The tombstone outlives the sweep.
- **Unverified owner (decision 8).** It was already modelled (`code_invalid`, no burn); a wrapper end-to-end case is added.
- **Parity with T69 round 3 (`feat/T69-sessions-ev` @ `82beef3`).** T69 diffed this stub against the real server: 47/47 identical for v1 and v0. The one difference was the bound:true 503's default `Retry-After`: the server says 60 (one provisioning attempt per device per 60 s), the stub said 5. The stub now says 60. The wrapper honours any value up to its 600 s cap.

**Tests added or changed (wrapper harness)**
- **N-6.**
  - `case_bound_wait_then_resolves`: has-fetched is armed at the claim 200, before any token 200.
  - `case_r4_failed_fsync_has_fetched`: a has-fetched fsync failure at the claim 200 finishes locally; at a token 200 it exits 1.
  - New: `r6_n6_claim_200_token_401_confirm_idle`, `r6_n6_bound_503_revoke_confirm_idle`, `r6_n6_401_before_claim_success_never_clears`.
- **v1.**
  - `r6_v1_transcript_bytes`: the wrapper's signature checked against an independently built node transcript, with NULs inside the challenge.
  - `r6_v1_wrapper_pairs`: against a v1-only stub.
  - `r6_v1_rejections`: wrong origin (trailing slash, other host, case), wrong purpose both ways, wrong deviceId, `sig` v2 / explicit "v0" / v0 proof while v0 is refused, then v1 accepted and v0 accepted when configured.
  - `r6_v1_relay_preview_to_prod`: a hostile preview origin relays a prod challenge; the proof is rejected by prod as v1 and as v0 for claim and token, with prod-origin controls.
- **Decisions 9 and 8.**
  - `r6_tombstone_reentered_expired_code`: re-entering an old code after its issuance expired → `code_invalid`, the deviceId is dropped, and the next code re-registers.
  - `r6_unverified_owner_terminal`.
  - The round-4/5 stub cases no longer reissue a text; they assert the 409.

**Results (local, Git Bash on Windows; real fsync, mawk and curl 7.64 unverified)**
- Wrapper harness: 510/510 (round 5: 446).
- Install: 41/41.
- P-1: 48/48 (`LITGUI_PLUGIN_DEPS` = a scratch dir with express@4 + kew).
- Against `07b051a` (`WRAPPER_UNDER_TEST`, `STUB_ACCEPT_V0=1` so the v0 wrapper can talk to the stub), the new cases fail 10 of 24 checks:
  - `r6_n6_claim_200_token_401_confirm_idle`: 6, because round 5 loops on "401 pre-first-fetch";
  - `r6_v1_transcript_bytes`: 3;
  - `r6_v1_wrapper_pairs`: 1, because no `sig`.

## 15. Round 7: combined-review fixes (2026-12-17; CombReview1, CombSecCodex1, CombSecGLM1)
Base `d674a99`. Only the wrapper-owned findings are covered here; the server findings belong to T69.

**Origin handshake (FINAL format; sent to the orchestrator and relayed to T69r4 on 2026-12-17)**
- **Request.** `POST /api/devices/challenge` is unchanged (`{"deviceId"}`).
- **Response.** The 200 body is `{"challenge":"<b64url>","origin":"<DEVICE_AUTH_ORIGIN>"}`.
  - `origin` is one added top-level JSON string: the server's configured `DEVICE_AUTH_ORIGIN`, byte for byte the string the server puts in the v1 transcript (§14).
  - It is emitted as plain `JSON.stringify` output, never null, and only on 200. Other members may follow; the wrapper ignores unknown keys and rejects duplicate keys.
- **Malformed origin.** If `DEVICE_AUTH_ORIGIN` is unset or fails `^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?$` (install.sh's api-base rule), challenge, claim and token all return the generic 503 `{"error":"Service temporarily unavailable"}` + `Retry-After: 5`. They never return a 200 without `origin`, and never a 401.
- **Wrapper rule.**
  - Before signing any claim or token proof, the wrapper requires a challenge 200 whose decoded `origin` string equals its api-base exactly (case-sensitive, no normalisation).
  - If it is absent, not a string or different, the wrapper signs and sends nothing and logs only the two hostnames. It sets the non-pairable status `server_mismatch` (detail "server origin does not match this device's API base") and retries with backoff.
  - It never counts as a 401 and never clears identity:
    - claim: a known non-commit, so ambiguity is unchanged;
    - token loop: backoff up to 60 s;
    - recheck: the tunnel stays up and the next poll comes after `RECHECK_RETRY`;
    - revoke confirmation: inconclusive.
- **Consequence.** A v0-only or rolled-back server (no `origin`) and a wrong-but-valid `DEVICE_AUTH_ORIGIN` can no longer unpair devices. They stop claim and token until fixed.
- **Rollout.** T69 round 4 must be live on an origin before any round-7 wrapper talks to it. A round-7 wrapper against a round-3 server sits in `server_mismatch` (safe, but no tunnel). T70 needs a panel label for `server_mismatch`.

**Wrapper and plugin (built)**
- **Legacy origin migration order (CombReview1 #6).**
  - `check_origin` decides (`origin_decide`), publishes `api-origin` durably, and only then removes the legacy state-dir `api-base` (`durable_rm`).
  - Every start removes a legacy file still present next to a published origin, which finishes an interrupted upgrade.
  - A stop before or after the publish never leaves an identity without either record.
- **Origin-tagged pairing drop (CombSecCodex1 F7).**
  - Format: `index.js` reads `/etc/litgui-tunnel/api-base` per request (first line, whitespace removed, must match install.sh's https rule, else 409 `unavailable`). It writes the drop as `origin <api-base>\n<code>\n` (atomic, 0640, as before).
  - Checking:
    - `take_code` reads the file once (≤ 512 bytes) and removes it.
    - A tag other than `API_BASE` byte for byte is discarded with a pairable error "pairing code was for another server -- enter it again".
    - A drop with no tag at all is discarded ("enter the pairing code again"). Such a drop comes from a pre-round-7 plugin, whose origin can't be established; that also covers the publisher that renames its file in after the one-time unlink.
  - All untagged drops are refused, not only those on a first start without `api-origin`. An old plugin process can still be running across the upgrade, and an untagged file carries no origin to check. The cost is re-entering one code once.
- **Pre-T72 paired, never fetched (GLM).**
  - `load_identity` arms has-fetched (durable; exit 1 if it can't) whenever the claimed marker names the loaded device id, a rebound pre-T72 empty marker included. A deleted row then goes through the two-401 confirmation to idle.
  - With that, has-fetched is armed only by `claim_succeeded` and `load_identity`; the round-6 arms in `acquire_token` (token 200, bound 503) could no longer fire and were removed.
  - `unauth` (401 without has-fetched) remains a never-clear classification.
- **Stub.**
  - The challenge 200 carries `origin` = the configured signing origin; `/__ctl/auth {"advertise":false}` omits it, as a pre-round-4 server does.
  - A malformed configured origin (`ORIGIN_RE`, http allowed only because the stub is plain http) gives the generic 503 on challenge, claim and token.
  - Harness `stub_session` has `challenge_for` (server-side checks, no handshake) and `wchallenge` (the wrapper's own `get_signed_challenge`).

**Tests added or changed**
- **Wrapper harness, new cases.**
  - `r7_legacy_migration_interrupted`: kill before publishing the origin, and between publishing it and the unlink.
  - `r7_drop_tag_checked`, `r7_first_start_untagged_queued_code`, `r7_publisher_rename_after_origin_reset`.
  - `r7_origin_mismatch_on_claim`, `r7_origin_mismatch_on_token_never_clears` (supervise, restart and a malformed server origin).
  - `r7_origin_absent_pre_round4_server`, `r7_origin_match_signs`.
  - `pre_t72_never_fetched_401_confirm_idle`, which replaces `pre_first_fetch_401_never_clears`.
- **Wrapper harness, updated cases.**
  - `r6_n6_bound_503_revoke_confirm_idle` (armed at load).
  - `r6_n6_401_before_claim_success_never_clears` (the pre-T72 half moved to the new case).
  - `r4_failed_fsync_has_fetched` (exit 1 at load).
  - `r5_take_code_normalisation` (tagged drops, 512-byte bound).
  - `r6_v1_rejections` (a malformed server origin gives 503).
  - `r6_v1_relay_preview_to_prod` (the hostile preview advertises its own origin).
- **P-1.** Tagged drop content; a missing, non-https or path-bearing api-base gives 409 `unavailable`; `server_mismatch` is non-pairable.

**Results (local, Git Bash on Windows; real fsync, mawk and curl 7.64 unverified)**
- **Wrapper harness: 542/542** (round 6: 510).
  - Full run on the final code, taken before two test-only edits: the `DROP_UNTAGGED` knob and a no-hang guard in `r7_legacy_migration_interrupted`.
  - Those two were re-run afterwards (13/13).
- **Install: 41/41. P-1: 52/52.**
- **Per-commit check.** Each intermediate commit was exported and its own cases run (item 1: 27/27, item 2: 29/29 + P-1 51/51, item 3: 46/46).
- **Against `d674a99`.** Run with `WRAPPER_UNDER_TEST` and `DROP_UNTAGGED=1`; 20 checks fail in the new cases:
  - `pre_t72_never_fetched_401_confirm_idle`: 4;
  - `r7_legacy_migration_interrupted`: 4;
  - `r7_first_start_untagged_queued_code`: 2;
  - `r7_origin_mismatch_on_claim`: 2;
  - `r7_origin_mismatch_on_token_never_clears`: 6. Round 6 signs for the wrong server origin, gets 401s, and the confirmed revoke clears the identity.
  - `r7_origin_absent_pre_round4_server`: 2.

## 16. Round 8: combined-review-2 fixes (2026-12-17; CombReview2, CombSecCodex2, CombSecGLM2; decision 13)
Base `974aae8`. Jon's `.26` test uses a frozen round-7 copy (`C:\dev\t26-drop-r7\`). Only the wrapper-owned findings are covered here.

**Store identity (FINAL format; sent to the orchestrator and relayed to T69r5 on 2026-12-17)**
- **Request.** `POST /api/devices/challenge` is unchanged.
- **Response.** The 200 body is `{"challenge":"<b64url>","origin":"<DEVICE_AUTH_ORIGIN>","store":"<store id>"}`. `store` is one added top-level JSON string:
  - read from a one-row D1 table (e.g. `meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)`, key `store_id`);
  - generated exactly once by the migration (`INSERT OR IGNORE`) as base64url without padding of 32 random bytes: 43 characters, `^[A-Za-z0-9_-]{43}$`. The wrapper accepts `^[A-Za-z0-9_-]{16,128}$`.
- **Meaning.** It identifies the database, not the deployment, the origin or the environment. It is never regenerated or rotated, and is kept across deploys, rollbacks and a restore of the same database. Preview and prod differ.
- **Always present.** It is emitted on every challenge 200 and is never null. A missing or unreadable row gives the generic 503 + `Retry-After: 5` on challenge, claim and token, never a 200 without `store` and never 401. Claim and token requests and the v1 transcript are unchanged: `store` is not signed.
- **Wrapper rule.**
  - Every proof needs a well-formed `store` in the challenge 200; if it is absent or malformed, nothing is sent and the device shows `server_mismatch`.
  - A claim accepts any well-formed store, and `claim_succeeded` records it.
  - An identity with a recorded store signs a token proof only for the same store, byte for byte. Otherwise: `server_mismatch`, nothing sent, never a 401, identity kept.
  - An identity without a recorded store signs with any well-formed store and adopts it on its first token 200.
- **Effect.** A valid but wrong D1 binding behind the right origin (CombSecCodex2 Medium) can no longer answer the two 401s that clear a healthy identity. The exception is an identity that has not yet adopted a store.
- **Rollout.** T69 round 5 must be live on an origin before any round-8 wrapper talks to it. A round-8 wrapper against round 4 sits in `server_mismatch` (safe, but no tunnel).

**Wrapper and plugin (built)**
- **Pairing bound to the active origin (CombReview2 P2, CombSecCodex2 Low).**
  - `status.json` gains `"origin"`: the origin this run has published (`ACTIVE_ORIGIN`, set at the end of `check_origin`; `""` before that, while the state is the non-pairable `starting`).
  - `/api/pair` reads ONE status snapshot. It requires state `idle`/`error`, and requires the snapshot's `origin` to equal root's api-base; otherwise 409 `{"state":"transition"}`. That covers an installer flip while the old service still says idle, and a pre-round-8 status without the field. It tags the drop from the snapshot.
  - A client may send the `origin` it displayed; a different value gives 409 `{"state":"stale"}`. The panel does not send it yet: the frontend (outside T72 scope) should pass `/api/cloud`'s `origin` with the code.
  - A rename that lands after the reset still carries the old service's origin, and the new wrapper discards it (round 7).
- **`revoked` under a mismatch (CombSecGLM2 #4).** During revoke confirmation a mismatch writes state `revoked` with detail "verifying with server -- <mismatch>"; the tunnel stays down. Elsewhere the state is still `server_mismatch`.
- **Store identity.**
  - `$STATE_DIR/store` holds `<deviceId> <store>` and counts only for the device id it names (`store_load`, at the start of `acquire_token`).
  - `claim_succeeded` writes it after device-id and before the claimed marker, so it can't name a stale identity. `clear_identity` removes it.
  - The store a claim went to is kept in memory (`CL_STORE`). A finalisation finished after a restart therefore records none and adopts the store on its first token 200 (`fetch_token`).
  - Logs carry an 8-character store prefix only.
- **Stub.**
  - The challenge 200 carries `store` (random per stub; `/__ctl/auth {"store":"<id>"}` replaces it, `{"store":null}` omits it).
  - The challenge needs a UUID-shaped deviceId (400 otherwise, as T69 round 4; CombReview2's test-fidelity note).

**Tests added or changed**
- **Wrapper harness.**
  - `r8_status_names_active_origin`, `r8_revoke_confirmation_mismatch_stays_revoked`.
  - `r8_store_recorded_at_claim`, `r8_store_mismatch_never_clears`: the wrong store also doesn't know the device; across a restart.
  - `r8_store_absent_pre_round5_server` (armed identity and claim), `r8_legacy_identity_adopts_store`.
  - `r7_origin_match_signs` now uses a UUID and checks the 400 for a non-UUID.
  - The relay case's hostile preview also advertises a store.
- **P-1.**
  - Installer flip while the old service is idle → 409 `transition`.
  - A status without, with an empty, or with a non-string origin → 409.
  - A client origin that is stale → 409; one that matches → 200, tagged from the snapshot.

**Results (local, Git Bash on Windows; real fsync, mawk and curl 7.64 unverified)**
- **Wrapper harness: 565/565** (round 7: 542). Install: 41/41. P-1: 57/57.
- **Per-commit check.** Each intermediate commit was exported and its own cases run (item 1: 15/15 + P-1 57/57; item 2: 14/14).
- **Against `974aae8` (`WRAPPER_UNDER_TEST`).** The new wrapper cases fail 17 checks:
  - `r8_status_names_active_origin`: 3;
  - `r8_revoke_confirmation_mismatch_stays_revoked`: 2;
  - `r8_store_recorded_at_claim`: 2;
  - `r8_store_mismatch_never_clears`: 5. Round 7 signs for the wrong store; that database answers 401s, and the confirmed revoke clears the identity.
  - `r8_store_absent_pre_round5_server`: 3;
  - `r8_legacy_identity_adopts_store`: 2.
- **P-1 against `974aae8`'s `index.js`.** The round-8 suite fails 6 tests.

## 17. Round 9: combined-review-3 fixes (2026-12-17; CombReview3, CombSecCodex3, CombSecGLM3)
Base `6f926b8`. The orchestrator defined the contract change below; it is final and needs no relay (T69 round 6 builds the server side).

**Store echo on claim and token (FINAL)**
- **Request.** Claim and token request bodies gain one top-level JSON string member, `"store"`: the store value from the challenge 200 the proof was signed against. For an armed identity that equals the recorded store, by the round-8 rule. It is not signed, and member order is not significant.
- **Server rule.** If `store` is present and malformed (`^[A-Za-z0-9_-]{16,128}$`) or differs byte for byte from the server's own `meta('store_id')`, the answer is the generic 503 `{"error":"Service temporarily unavailable"}` + `Retry-After: 5`. That happens BEFORE signature verification, challenge consumption or any 400/401. If `store` is absent (older wrappers), behaviour is unchanged.
- **Wrapper.** Round 9 always sends it.
- **Effect.** A token request routed to a different database than its challenge (split routing; CombReview3 P2, CombSecCodex3 Medium) gets a 503 (an inconclusive retry) and never a 401, so it can no longer clear an identity.
- **Residual: a restored database.** A database restored with the same store id that has lost a binding still answers same-store 401s. That is correct behaviour for a deleted device; the restore procedure (T69 §R6) keeps revocation in mind.

**Wrapper (built)**
- **Store echo.** Claim and token bodies carry `"store":"<CHALLENGE_STORE>"`.
- **Store in the claim record (CombReview3 P2, CombSecCodex3 Low).**
  - The record format is now `v3 … <inflight> <store>` (`-` before any attempt).
  - `claim_attempt` sets `CL_STORE` and persists it with `inflight=1` before the claim is sent; `final` keeps it; `claim_load` restores it.
  - So a finalisation finished after a restart still writes the store file and the identity stays pinned.
  - A v2 record (rounds 4-8) still loads, with the store unknown and adopted on the first token 200. A v3 record with a malformed store is discarded as unreadable.
  - A new code clears `CL_STORE`; re-entering the same expired code keeps it.
- **Store unknown (GLM).** `acquire_token` logs "Server data store unknown for this identity -- will adopt it on the first token 200" once per identity pass when no store is recorded.

**Stub.**
- Implements the echo rule on claim and token: a malformed or different `store` gives the generic 503 before auth or consumption; an absent one is unchanged.
- `/__ctl/auth {"verifierStore":"<id>"}` makes claim and token compare against another store, modelling split routing.

**Tests added**
- `r9_store_echo_sent`: every claim and token echoes the store, and the record holds it at dispatch.
- `r9_split_routing_token_never_401`: the token is routed to a database that doesn't know the device, giving 503s, never 401, identity kept.
- `r9_final_record_pins_store`: a `final` v3 record with no store file pins the store, and a wrong store before the first token 200 gives `server_mismatch`. A malformed v3 store record is discarded.
- `r9_store_unknown_logged_once`.
- `r9_stub_store_echo`: a wrong store on claim gives 503 + `Retry-After: 5` before auth, and the same proof then succeeds; a malformed store on token gives 503, not 401; no store member is unchanged.

**Results (local, Git Bash on Windows; real fsync, mawk and curl 7.64 unverified)**
- **Wrapper harness: 580/580** (round 8: 565). Install: 41/41. P-1: 57/57.
- **Per-commit check.** Each intermediate commit was exported and its own cases run (item 1: 20/20, item 2: 21/21).
- **Against `6f926b8` (`WRAPPER_UNDER_TEST`).** The new wrapper cases fail 8 checks:
  - `r9_store_echo_sent`: 2;
  - `r9_split_routing_token_never_401`: 2. Round 8 gets the 401s and the confirmed revoke clears the identity.
  - `r9_final_record_pins_store`: 3. The v3 record is unreadable, so the device is left unpaired.
  - `r9_store_unknown_logged_once`: 1.
- **Against `6f926b8`'s stub.** `r9_stub_store_echo` fails 2 of 3 checks.
- **One flake.** In a targeted run, `r5_final_record_no_network` failed once at "setup pair" (the pairing wait timed out under load). It passed on an immediate re-run and in the full run.

**Round 10 (test and doc only; CombReview4, CombSecCodex4, CombSecGLM4; the wrapper and `plugin/*.js` are unchanged from `83aae1b`)**
- **Stub body admission now matches production** (`claim.js`, `token.js`, `lib/device-auth.js` `storeEchoMismatch`).
  - The store echo is checked only on a non-null, non-array object (an own `store` member).
  - A JSON value that is not an object (number, string, boolean, null, array; an array containing `store` included) gets production's shape error: claim 400 `{"error":"auth_failed"}`, token 400 `{"error":"deviceId is required"}`. Before this it was a `TypeError` that could take the stub down.
  - Invalid or empty JSON on claim and token gets 400 `{"error":"Invalid JSON"}`.
  - A malformed configured origin still answers the 503 first.
  - Case: `r10_stub_non_object_bodies`.
- **Known residual: wrapper rollback to round 8.** A round-8 wrapper reads only v2 claim records and discards a v3 record as unreadable. A rollback therefore loses any in-flight or unfinalised claim (pending, expired-awaiting-re-entry or `final`), and that device must be re-paired with a new code. Finalised identities (device-id, claimed, has-fetched, store file) are unaffected.
- **Known residual (Info): a malformed v3 store discards the whole record.** `claim_load` treats a v3 record whose store field is neither `-` nor `^[A-Za-z0-9_-]{16,128}$` as unreadable and discards it, even when it is `final` or ambiguous. A claim that may have committed is then orphaned and the device needs a new code. This is reachable only through corruption or manual editing, since the wrapper writes only validated stores. Not changed in round 10 (the wrapper is frozen for `.26`); the optional fix is to load a malformed store as `-` (unknown, adopted on the first token 200) and keep the rest of the record.
