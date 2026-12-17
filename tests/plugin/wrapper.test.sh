#!/bin/bash
# T72 harness for plugin/litgui-tunnel-wrapper.sh -- no device needed.
#
# Each case runs the REAL wrapper (sourced; main() called in a subshell)
# against tests/plugin/stub-api.mjs, with tests/plugin/fake-cloudflared.sh
# as the tunnel binary. Paths are redirected into a scratch dir; `sleep`
# is shadowed with a short real sleep that advances the wrapper's virtual
# monotonic clock (VCLOCK), so 60 s confirmations and 15 min
# windows run in milliseconds. Assertions read the stub's request log,
# the fake cloudflared log, the state files and status.json.
#
#   bash tests/plugin/wrapper.test.sh [case ...]
# Needs: bash, node, curl, openssl (ed25519), basenc, sha256sum.
set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# WRAPPER_UNDER_TEST: run the cases against another copy (e.g. an older
# revision, to show a case catches the old behaviour).
WRAPPER="${WRAPPER_UNDER_TEST:-$(cd "$HERE/../.." && pwd)/plugin/litgui-tunnel-wrapper.sh}"
PASS=0
FAIL=0
FAILED=()
CASE=""
T=""
BASE=""
STUB_PID=""
WPID=""

ok()  { PASS=$((PASS + 1)); echo "  ok   - $1"; }
bad() { FAIL=$((FAIL + 1)); FAILED+=("$CASE: $1"); echo "  FAIL - $1"; }
check() { local d="$1"; shift; if "$@"; then ok "$d"; else bad "$d"; fi; }

# -- scratch + stub ---------------------------------------------------
setup() {
  T="$(mktemp -d)"
  mkdir -p "$T/state/bin" "$T/pair" "$T/run" "$T/stub" "$T/conf"
  node "$HERE/stub-api.mjs" "$T/stub" &
  STUB_PID=$!
  local i
  for (( i=0; i<100; i++ )); do [ -s "$T/stub/port" ] && break; command sleep 0.05; done
  BASE="http://127.0.0.1:$(cat "$T/stub/port")"
  echo "$BASE" > "$T/conf/api-base"
  echo "boot-1" > "$T/boot_id"
  openssl genpkey -algorithm ed25519 -out "$T/state/device.key" 2>/dev/null
  cp "$HERE/fake-cloudflared.sh" "$T/state/bin/cloudflared"
  chmod 0755 "$T/state/bin/cloudflared"
  # The wrapper re-verifies the binary's sha256 before every launch:
  # pin the fake.
  FAKE_SHA="$(sha256sum "$T/state/bin/cloudflared" | cut -d' ' -f1)"
  export FAKE_CF_LOG="$T/cf.log"
  : > "$FAKE_CF_LOG"
  : > "$T/stub/requests.jsonl"
  WRAPPER_EXTRA=""
}

teardown() {
  stop_wrapper
  # Reap any fake cloudflared still alive (only possible on a failure).
  local p
  for p in $(sed -n 's/^start pid=\([0-9]*\).*/\1/p' "$FAKE_CF_LOG" 2>/dev/null); do
    kill -KILL "$p" 2>/dev/null || true
  done
  kill "$STUB_PID" 2>/dev/null || true
  wait "$STUB_PID" 2>/dev/null || true
  if [ "${KEEP:-0}" = 1 ]; then echo "  (kept $T)"; else rm -rf "$T"; fi
}

ctl() {
  local data="${2:-}"
  [ -n "$data" ] || data='{}'
  curl -s -X POST "$BASE/__ctl/$1" -H 'Content-Type: application/json' -d "$data"
}

# -- wrapper under test -------------------------------------------------
# Virtual monotonic time: the wrapper's clock is mono_now (/proc/uptime);
# the harness shadows it as real uptime + VOFF, and `sleep N` sleeps
# 0.05 s for real while advancing VOFF by N. Real HTTP time still counts.
# VOFF persists in $T/voff so time stays continuous across wrapper
# restarts (same "boot"); the wall clock advances with it, plus a
# test-controlled step in $T/woff; the boot id is $T/boot_id.
VCLOCK='VOFF=$(cat "$T/voff" 2>/dev/null || echo 0)
mono_now() { local up rest; read -r up rest < /proc/uptime; NOW=$(( ${up%.*} + VOFF )); }
sleep() { command sleep 0.05; VOFF=$(( VOFF + ${1%%.*} )); echo "$VOFF" > "$T/voff"; }
wall_now() { WALL=$(( $(date +%s) + VOFF + $(cat "$T/woff" 2>/dev/null || echo 0) )); }'

# Point a sourced wrapper at the scratch dir.
WRAPPER_PATHS='STATE_DIR="$T/state"; PAIR_DIR="$T/pair"; RUN_DIR="$T/run"
BIN_DIR="$STATE_DIR/bin"; CF_BIN="$BIN_DIR/cloudflared"; CF_SHA256="$FAKE_SHA"
API_BASE_FILE="$T/conf/api-base"; DEVICE_ID_FILE="$STATE_DIR/device-id"
KEY_FILE="$STATE_DIR/device.key"; CLAIMED_FLAG="$STATE_DIR/claimed"
FETCHED_FLAG="$STATE_DIR/has-fetched"; CLAIM_PENDING_FILE="$STATE_DIR/claim-pending"
CLAIM_EXPIRED_FILE="$STATE_DIR/claim-expired"; BOOT_ID_FILE="$T/boot_id"'

# WRAPPER_EXTRA: shell code evaluated after sourcing (per-case overrides).
start_wrapper() {
  (
    # shellcheck source=/dev/null
    source "$WRAPPER"
    eval "$WRAPPER_PATHS"
    RECHECK_INTERVAL=20
    ensure_cloudflared() { :; }
    eval "$VCLOCK"
    eval "$WRAPPER_EXTRA"
    if [ "${WTRACE:-0}" = 1 ]; then set -x; fi
    main
  ) >> "$T/wrapper.log" 2>&1 &
  WPID=$!
}

stop_wrapper() {
  [ -n "$WPID" ] || return 0
  if kill -0 "$WPID" 2>/dev/null; then
    kill -TERM "$WPID" 2>/dev/null || true
    local i
    for (( i=0; i<100; i++ )); do kill -0 "$WPID" 2>/dev/null || break; command sleep 0.05; done
    kill -KILL "$WPID" 2>/dev/null || true
  fi
  wait "$WPID" 2>/dev/null
  WRAPPER_RC=$?
  WPID=""
}

# Wait (real time, default 30 s) until the command succeeds.
wait_for() {
  local secs="$1"; shift
  local end=$(( $(date +%s) + secs ))
  while [ "$(date +%s)" -lt "$end" ]; do
    "$@" && return 0
    command sleep 0.05
  done
  return 1
}

wrapper_exited() { ! kill -0 "$WPID" 2>/dev/null; }
wrapper_alive()  { kill -0 "$WPID" 2>/dev/null; }
exit_code()      { wait "$WPID" 2>/dev/null; WRAPPER_RC=$?; WPID=""; echo "$WRAPPER_RC"; }

# -- observations -------------------------------------------------------
status_valid() { node -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' "$T/run/status.json" 2>/dev/null; }
status_get() { node -e 'try{const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(s[process.argv[2]]))}catch(e){process.stdout.write("<invalid>")}' "$T/run/status.json" "$1"; }
state_is() { [ "$(status_get state)" = "$1" ]; }
reqs() {  # reqs <endpoint> [status] -> count
  local pat="\"ep\":\"$1\""
  [ -n "${2:-}" ] && pat="$pat,\"status\":$2"
  grep -c "$pat" "$T/stub/requests.jsonl" 2>/dev/null || true
}
reqs_at_least() { [ "$(reqs "$1" "${3:-}")" -ge "$2" ]; }
cf_starts() { grep -c '^start' "$FAKE_CF_LOG" 2>/dev/null || true; }
cf_starts_at_least() { [ "$(cf_starts)" -ge "$1" ]; }
cf_last_token() { sed -n 's/^start pid=[0-9]* token=\([^ ]*\).*/\1/p' "$FAKE_CF_LOG" | tail -n1; }
cf_last_pid() { sed -n 's/^start pid=\([0-9]*\).*/\1/p' "$FAKE_CF_LOG" | tail -n1; }
cf_running() { local p; p="$(cf_last_pid)"; [ -n "$p" ] && kill -0 "$p" 2>/dev/null; }
cf_none_running() {
  local p
  for p in $(sed -n 's/^start pid=\([0-9]*\).*/\1/p' "$FAKE_CF_LOG"); do
    kill -0 "$p" 2>/dev/null && return 1
  done
  return 0
}
device_id() { head -n1 "$T/state/device-id" 2>/dev/null | tr -d '[:space:]'; }
bound_ids() { ctl state | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(Object.keys(JSON.parse(s).bound).join(" ")))'; }
log_has() { grep -q -- "$1" "$T/wrapper.log"; }
drop_code() { printf '%s\n' "$1" > "$T/pair/code"; }

# Pair a fresh device end to end; leaves the wrapper supervising.
pair_running() {
  ctl code '{"code":"PAIR1234","name":"Den"}' > /dev/null
  start_wrapper
  drop_code pair1234
  wait_for 30 cf_starts_at_least 1 && wait_for 10 state_is running
}

# ======================================================================
case_fresh_pair() {
  check "pairs and starts cloudflared" pair_running
  local id; id="$(device_id)"
  check "device-id is the server-minted id" test -n "$id"
  check "claimed + has-fetched flags written" test -f "$T/state/claimed" -a -f "$T/state/has-fetched"
  check "cloudflared got the token via env" test "$(cf_last_token)" = "tok-$id"
  check "status.json valid + running" status_valid
  check "status name from token response" test "$(status_get name)" = "Den"
  check "status deviceId" test "$(status_get deviceId)" = "$id"
}

case_recheck_refreshes_name() {
  pair_running || { bad "setup pair"; return; }
  ctl set "{\"deviceId\":\"$(device_id)\",\"name\":\"Kitchen\"}" > /dev/null
  check "recheck picks up the rename" wait_for 30 eval '[ "$(status_get name)" = "Kitchen" ]'
  check "no restart on a plain recheck" test "$(cf_starts)" = 1
}

case_recheck_503_keeps_tunnel() {
  pair_running || { bad "setup pair"; return; }
  ctl script '{"endpoint":"token","responses":[{"status":503,"body":{"error":"x"}},{"status":503,"body":{"error":"x"}}]}' > /dev/null
  check "two 503 rechecks consumed" wait_for 30 reqs_at_least token 2 503
  check "tunnel still up, same process" cf_running
  check "no restart" test "$(cf_starts)" = 1
  check "identity kept" test -f "$T/state/claimed" -a -s "$T/state/device-id"
}

case_child_exit_restarts_service() {
  pair_running || { bad "setup pair"; return; }
  touch "$FAKE_CF_LOG.die"
  check "wrapper exits when cloudflared dies" wait_for 30 wrapper_exited
  check "exit code 1 (systemd restarts)" test "$(exit_code)" = 1
  check "status error" state_is error
}

case_sigterm_stops_tunnel() {
  pair_running || { bad "setup pair"; return; }
  stop_wrapper
  check "exit 0 on TERM" test "$WRAPPER_RC" = 0
  check "cloudflared stopped" wait_for 10 cf_none_running
}

case_pre_first_fetch_401_never_clears() {
  # Claimed locally but never fetched; server says 401 (T60 lock: not a
  # kill-switch before the first success).
  echo "00000000-0000-4000-8000-000000000000" > "$T/state/device-id"
  touch "$T/state/claimed"
  start_wrapper
  check "token 401s observed" wait_for 30 reqs_at_least token 2 401
  check "wrapper still running" wrapper_alive
  check "status error 401 pre-first-fetch" wait_for 5 eval '[ "$(status_get detail)" = "401 pre-first-fetch" ]'
  check "identity kept" test -f "$T/state/claimed" -a -s "$T/state/device-id"
  check "no tunnel started" test "$(cf_starts)" = 0
  check "never entered revoke confirmation" eval '! grep -q "Revoke" "$T/wrapper.log"'
}

# -- D-1 ---------------------------------------------------------------------
# Trace every status write and every token fetch (virtual time + whether
# the claimed flag existed at that moment).
D1_TRACE='eval "orig_$(declare -f status_write)"; status_write() { echo "$1|${2:-}" >> "$T/status.trace"; orig_status_write "$@"; }
eval "orig_$(declare -f fetch_token)"; fetch_token() { mono_now; echo "$NOW $([ -f "$CLAIMED_FLAG" ] && echo claimed || echo unclaimed)" >> "$T/polls"; orig_fetch_token; }'
traced() { grep -qxF -- "$1" "$T/status.trace" 2>/dev/null; }
identity_intact() { [ -f "$T/state/claimed" ] && [ -f "$T/state/has-fetched" ] && [ -s "$T/state/device-id" ]; }
identity_cleared() { [ ! -e "$T/state/claimed" ] && [ ! -e "$T/state/has-fetched" ] && [ ! -e "$T/state/device-id" ]; }
poll_line() { sed -n "${1}p" "$T/polls"; }
req_field() {  # req_field <endpoint> <n> <field>: field of the n-th request body
  grep "\"ep\":\"$1\"" "$T/stub/requests.jsonl" | sed -n "${2}p" |
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s);process.stdout.write(String(r.req[process.argv[1]]??""))})' "$3"
}
req_status() { grep "\"ep\":\"$1\"" "$T/stub/requests.jsonl" | sed -n "${2}p" | sed -n 's/.*"status":\([0-9]*\).*/\1/p'; }
total_reqs() { wc -l < "$T/stub/requests.jsonl"; }

case_revoke_confirmed_returns_idle() {
  WRAPPER_EXTRA="$D1_TRACE"
  pair_running || { bad "setup pair"; return; }
  local id; id="$(device_id)"
  ctl revoke "{\"deviceId\":\"$id\"}" > /dev/null
  check "back to idle after the second 401" wait_for 40 eval 'state_is idle && traced "idle|access revoked -- enter a new pairing code"'
  check "first 401 reported as revoked while confirming" traced "revoked|verifying with server"
  check "tunnel stopped" cf_none_running
  check "identity cleared (claimed, has-fetched, device-id)" identity_cleared
  check "two token 401s" test "$(reqs token 401)" = 2
  local n; n="$(grep -c . "$T/polls")"
  check "identity intact at the confirmation fetch" eval '[ "$(poll_line '"$n"' | cut -d" " -f2)" = claimed ]'
  local d=$(( $(poll_line "$n" | cut -d' ' -f1) - $(poll_line $(( n - 1 )) | cut -d' ' -f1) ))
  check "confirmation ~60s after the first 401 (got $d)" in_range "$d" 60 71
  check "fresh challenge for the confirmation" test "$(req_field token "$(reqs token)" challenge)" != "$(req_field token $(( $(reqs token) - 1 )) challenge)"
  check "wrapper keeps running (no exit)" wrapper_alive
  local before; before="$(total_reqs)"
  command sleep 1.5
  check "idle = zero network" test "$(total_reqs)" = "$before"
  # Re-pair with a new code: same install-time key, new server-minted id.
  ctl code '{"code":"REPAIR22","name":"Den 2"}' > /dev/null
  drop_code REPAIR22
  check "re-paired and running again" wait_for 30 eval 'cf_starts_at_least 2 && state_is running'
  check "new deviceId" test -n "$(device_id)" -a "$(device_id)" != "$id"
  check "same public key re-registered" test "$(req_field register 1 publicKey)" = "$(req_field register 2 publicKey)"
  check "new identity bound server-side" test "$(bound_ids)" = "$(device_id)"
}

case_revoke_spurious_401_resumes() {
  WRAPPER_EXTRA="$D1_TRACE"
  pair_running || { bad "setup pair"; return; }
  local id; id="$(device_id)"
  script_token '[{"status":401,"body":{"error":"Unauthorized"}}]'
  check "tunnel restarted after the confirmation 200" wait_for 40 cf_starts_at_least 2
  check "first child was killed on the first 401" grep -q "stop pid=$(sed -n 's/^start pid=\([0-9]*\).*/\1/p' "$FAKE_CF_LOG" | head -n1)" "$FAKE_CF_LOG"
  check "status went revoked, then running" eval 'traced "revoked|verifying with server" && wait_for 10 state_is running'
  check "identity intact" identity_intact
  check "same deviceId" test "$(device_id)" = "$id"
  check "no re-register" test "$(reqs register)" = 1
}

case_revoke_then_503_keeps_identity() {
  WRAPPER_EXTRA="$D1_TRACE"
  pair_running || { bad "setup pair"; return; }
  script_token '[{"status":401,"body":{"error":"Unauthorized"}},{"status":503,"body":{"error":"Tunnel not provisioned"}}]'
  check "503 on the confirmation -> token loop -> running again" wait_for 40 eval 'cf_starts_at_least 2 && state_is running'
  check "token loop status seen" traced "waiting-tunnel|claimed; fetching token"
  check "identity intact" identity_intact
}

case_revoke_inconclusive_never_clears() {
  pair_running || { bad "setup pair"; return; }
  # recheck: challenge ok + token 401; confirmations: challenge 500,
  # token 429, token 500, token 402 (stand-in for a future B-1 status),
  # then a real 200.
  ctl script '{"endpoint":"challenge","responses":[{"real":true},{"status":500,"body":{}}]}' > /dev/null
  script_token '[{"status":401,"body":{}},{"status":429,"body":{}},{"status":500,"body":{}},{"status":402,"body":{"error":"future B-1 status"}}]'
  check "eventually resumes" wait_for 60 eval 'cf_starts_at_least 2 && state_is running'
  check "never cleared identity" identity_intact
  check "no re-register" test "$(reqs register)" = 1
  check "each inconclusive confirmation logged" test "$(grep -c 'Revoke confirmation inconclusive' "$T/wrapper.log")" = 4
}

case_revoke_on_restart_path() {
  # Service restarted while revoked (e.g. reboot): the INITIAL token
  # fetch sees the 401 -> same confirmation -> idle.
  pair_running || { bad "setup pair"; return; }
  stop_wrapper
  ctl revoke "{\"deviceId\":\"$(device_id)\"}" > /dev/null
  start_wrapper
  check "idle with identity cleared" wait_for 40 eval 'state_is idle && identity_cleared'
  check "no tunnel started on the revoked restart" test "$(cf_starts)" = 1
  check "wrapper still running" wrapper_alive
}

case_recheck_429_and_unknown_never_clear() {
  pair_running || { bad "setup pair"; return; }
  script_token '[{"status":429,"body":{}},{"status":402,"body":{}},{"status":400,"body":{}}]'
  check "three odd rechecks consumed" wait_for 40 eval '[ "$(reqs token 429)" = 1 ] && [ "$(reqs token 402)" = 1 ] && [ "$(reqs token 400)" = 1 ]'
  check "tunnel never touched" test "$(cf_starts)" = 1
  check "identity intact" identity_intact
  check "no revoke state" eval '! grep -q "Revoke" "$T/wrapper.log"'
}

case_boot_inconsistent_state() {
  touch "$T/state/claimed" "$T/state/has-fetched"   # claimed, no device-id
  start_wrapper
  check "reset to idle" wait_for 20 state_is idle
  check "flags removed" identity_cleared
  check "no network while idle" test "$(total_reqs)" = 0
  stop_wrapper
  rm -f "$T/run/status.json"
  echo "not-a-uuid" > "$T/state/device-id"; touch "$T/state/claimed"
  start_wrapper
  check "non-UUID device-id + claimed -> idle" wait_for 20 eval 'state_is idle && identity_cleared'
  stop_wrapper
  rm -f "$T/run/status.json"
  touch "$T/state/has-fetched"                        # leftover of an interrupted clear
  start_wrapper
  check "stray has-fetched without claimed is removed" wait_for 20 eval 'state_is idle && [ ! -e "$T/state/has-fetched" ]'
}

case_fresh_device_idle_no_network() {
  start_wrapper
  check "idle" wait_for 20 state_is idle
  command sleep 2
  check "zero requests while idle (no register at launch)" test "$(total_reqs)" = 0
  check "no device-id yet" test ! -e "$T/state/device-id"
}

case_reregister_each_attempt() {
  ctl code '{"code":"GOOD1234","name":"Den"}' > /dev/null
  start_wrapper
  drop_code BADC0DE1
  check "bad code -> error" wait_for 30 eval 'state_is error && [ "$(reqs claim 400)" = 1 ]'
  local first; first="$(device_id)"
  drop_code GOOD1234
  check "good code pairs" wait_for 30 cf_starts_at_least 1
  check "two registrations, same public key" eval '[ "$(reqs register 200)" = 2 ] && [ "$(req_field register 1 publicKey)" = "$(req_field register 2 publicKey)" ]'
  check "new deviceId per attempt (device-id updated)" test -n "$first" -a "$(device_id)" != "$first"
  check "claim used the new id" test "$(req_field claim 2 deviceId)" = "$(device_id)"
  check "bad code not retried" test "$(reqs claim)" = 2
}

case_stale_staged_key() {
  # Legacy state: registered long ago (device-id on disk, not claimed),
  # then the sweep aged the staged key out. Old wrapper: claim with the
  # stale id -> uniform 400 forever. New: re-register first -> pairs.
  local old
  old="$(curl -s -X POST "$BASE/api/devices/register" -H 'Content-Type: application/json' \
    -d "{\"publicKey\":\"$(openssl pkey -in "$T/state/device.key" -pubout -outform DER | tail -c 32 | basenc --base64url | tr -d '=')\"}" |
    sed -n 's/.*"deviceId":"\([^"]*\)".*/\1/p')"
  echo "$old" > "$T/state/device-id"
  ctl forget-staged > /dev/null
  ctl code '{"code":"STALE123","name":"Den"}' > /dev/null
  start_wrapper
  drop_code STALE123
  check "pairs despite the swept staged key" wait_for 30 eval 'cf_starts_at_least 1 && state_is running'
  check "claimed with a fresh id, not the stale one" test "$(device_id)" != "$old" -a "$(req_field claim 1 deviceId)" = "$(device_id)"
}

case_claim_503_keeps_code() {
  WRAPPER_EXTRA="$D1_TRACE"
  ctl code '{"code":"KEEP1234","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"claim","responses":[{"status":503,"body":{"error":"Service unavailable"}}]}' > /dev/null
  start_wrapper
  drop_code KEEP1234
  check "pairs on the retry without a new code" wait_for 30 eval 'cf_starts_at_least 1 && state_is running'
  check "two claims, same code, same deviceId" eval '[ "$(reqs claim)" = 2 ] && [ "$(req_field claim 1 code)$(req_field claim 2 code)" = KEEP1234KEEP1234 ] && [ "$(req_field claim 1 deviceId)" = "$(req_field claim 2 deviceId)" ]'
  check "first 503, second 200" test "$(req_status claim 1)$(req_status claim 2)" = "503200"
  check "fresh challenge for the retry" test "$(req_field claim 1 challenge)" != "$(req_field claim 2 challenge)"
  check "one register: the retry keeps the deviceId" test "$(reqs register)" = 1
  check "no token probe during reconciliation" test "$(reqs token 401)" = 0
  check "status said confirming, never error" eval 'traced "claiming|confirming pairing with server" && ! grep -q "^error|" "$T/status.trace"'
}

# -- Round 3: claim reconciliation by idempotent claim retry (C1/C2) -------
# Times (virtual monotonic) of status writes, and has-fetched at each
# API request.
TIMED_TRACE='eval "origt_$(declare -f status_write)"; status_write() { mono_now; echo "$NOW|$1|${2:-}" >> "$T/status.timed"; origt_status_write "$@"; }'
FETCH_TRACE='eval "origa_$(declare -f api_post)"; api_post() { echo "$1 $([ -f "$FETCHED_FLAG" ] && echo fetched || echo -)" >> "$T/api.trace"; origa_api_post "$@"; }'
ev_time() { grep "\"ep\":\"$1\"" "$T/stub/requests.jsonl" | head -n1 | sed -n 's/.*"t":\([0-9]*\).*/\1/p'; }
pending_field() { awk -v f="$1" '{print $f}' "$T/state/claim-pending" 2>/dev/null; }
timed_first() { grep -F -- "|$1" "$T/status.timed" | head -n1 | cut -d'|' -f1; }
virt() { cat "$T/voff" 2>/dev/null || echo 0; }
virt_at_least() { [ "$(virt)" -ge "$1" ]; }
mono_harness() { local up rest; read -r up rest < /proc/uptime; echo $(( ${up%.*} + $(virt) )); }

case_inflight_commit_after_client_timeout() {
  # The server commits 4 s after the claim ARRIVES; the client gives up
  # at 2 s. A token probe at that moment would have said 401. The retry
  # (same id + code) waits behind the in-flight claim, then gets the C1
  # replay 200.
  WRAPPER_EXTRA="HTTP_MAX_TIME=2; $D1_TRACE"
  ctl code '{"code":"INFL1234","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"claim","responses":[{"real":true,"commitDelayMs":4000}]}' > /dev/null
  start_wrapper
  drop_code INFL1234
  check "paired" wait_for 60 eval 'cf_starts_at_least 1 && state_is running'
  local gone commit
  gone="$(ev_time client-gone)"; commit="$(ev_time commit)"
  check "client timed out BEFORE the server committed (gone=$gone commit=$commit)" eval '[ -n "$gone" ] && [ -n "$commit" ] && [ "$gone" -lt "$commit" ]'
  check "one register; every claim used the same deviceId" eval '[ "$(reqs register)" = 1 ] && [ "$(grep "\"ep\":\"claim\"" "$T/stub/requests.jsonl" | grep -c "\"deviceId\":\"$(device_id)\"")" = "$(reqs claim)" ]'
  check "the replay was answered 200 (C1)" eval '[ "$(reqs claim 200)" -ge 1 ]'
  check "exactly one binding, ours" test "$(bound_ids)" = "$(device_id)"
  check "pending record cleared, claimed durable" test ! -e "$T/state/claim-pending" -a -f "$T/state/claimed"
}

case_code_invalid_is_terminal_after_ambiguity() {
  WRAPPER_EXTRA="$D1_TRACE"
  ctl code '{"code":"TERM1234","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"claim","responses":[{"status":503,"body":{}},{"status":400,"body":{"error":"auth_failed"}},{"status":400,"body":{"error":"code_invalid"}}]}' > /dev/null
  start_wrapper
  drop_code TERM1234
  check "auth_failed after ambiguity retried, code_invalid ended it" wait_for 30 eval 'state_is error && [ "$(reqs claim)" = 3 ]'
  check "error names the HTTP status" test "$(status_get detail)" = "claim failed HTTP 400"
  check "pending record dropped" test ! -e "$T/state/claim-pending"
  command sleep 1
  check "no further claims" test "$(reqs claim)" = 3
  ctl code '{"code":"NEXT1234","name":"Den"}' > /dev/null
  drop_code NEXT1234
  check "a new code gets a new deviceId and pairs" wait_for 30 eval 'cf_starts_at_least 1 && [ "$(reqs register)" = 2 ]'
}

case_nested_or_duplicate_error_is_not_terminal() {
  ctl code '{"code":"NEST1234","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"claim","responses":[{"status":503,"body":{}},{"status":400,"body":{"detail":{"error":"code_invalid"}}},{"status":400,"body":"{\"error\":\"code_invalid\",\"error\":\"code_invalid\"}"}]}' > /dev/null
  start_wrapper
  drop_code NEST1234
  check "nested/duplicated code_invalid retried; pairs on the real claim" wait_for 40 eval 'cf_starts_at_least 1 && state_is running'
  check "one register" test "$(reqs register)" = 1
}

case_pre_contract_server_then_same_code() {
  # Today's server (no C1/C2): a committed claim whose reply was lost
  # answers every retry with the uniform 400 -- after an unknown outcome
  # that is not terminal, so the id is kept until the deadline. Once the
  # server has C1, re-entering the SAME code reuses the id and resolves.
  WRAPPER_EXTRA="HTTP_MAX_TIME=2; PAIR_CODE_TTL=60; $D1_TRACE"
  ctl contract '{"claim":false}' > /dev/null
  ctl code '{"code":"SAME1234","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"claim","responses":[{"real":true,"delayMs":4000}]}' > /dev/null
  start_wrapper
  drop_code SAME1234
  check "gives up at the deadline with a pairable error that says so" \
    wait_for 60 eval 'state_is error && [ "$(status_get detail)" = "pairing not confirmed -- enter the code again or a new one" ]'
  check "never minted a second deviceId" test "$(reqs register)" = 1
  check "retries got the uniform 400" eval '[ "$(reqs claim 400)" -ge 2 ]'
  check "expired claim remembered" test -f "$T/state/claim-expired"
  local id; id="$(device_id)"
  ctl contract '{"claim":true}' > /dev/null
  drop_code SAME1234
  check "same code again -> same deviceId -> C1 replay 200 -> paired" wait_for 40 eval 'cf_starts_at_least 1 && state_is running'
  check "still one register; same id" test "$(reqs register)" = 1 -a "$(device_id)" = "$id"
}

case_restart_near_deadline() {
  WRAPPER_EXTRA="PAIR_CODE_TTL=100; $TIMED_TRACE"
  ctl code '{"code":"NEAR1234","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"claim","responses":['"$(printf '{"status":503,"body":{}},%.0s' {1..30})"'{"status":503,"body":{}}]}' > /dev/null
  start_wrapper
  drop_code NEAR1234
  check "retrying for 60+ virtual seconds" wait_for 40 eval 'virt_at_least 60 && [ -f "$T/state/claim-pending" ]'
  local dl_before t0
  dl_before="$(pending_field 5)"
  t0="$(timed_first "claiming|code received")"
  stop_wrapper
  rm -f "$T/run/status.json"
  start_wrapper
  check "resumed, deadline unchanged by the restart" wait_for 10 eval '[ "$(pending_field 5)" = "$dl_before" ] && log_has "Resuming the pending claim"'
  check "gives up at the ORIGINAL deadline" wait_for 40 eval 'state_is error && [ "$(status_get detail)" = "pairing not confirmed -- enter the code again or a new one" ]'
  local t_err; t_err="$(timed_first "error|pairing not confirmed")"
  check "error ~100 s after the code, not after the restart (got $(( t_err - t0 )))" in_range "$(( t_err - t0 ))" 100 111
  check "after restart: starting -> claiming, nothing pairable first" \
    eval '[ "$(grep -A1 "|starting|" "$T/status.timed" | tail -n1 | cut -d"|" -f2)" = claiming ]'
  check "one register" test "$(reqs register)" = 1
}

case_reboot_uses_wall_clock() {
  WRAPPER_EXTRA="PAIR_CODE_TTL=300"
  ctl code '{"code":"BOOT1234","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"claim","responses":['"$(printf '{"status":503,"body":{}},%.0s' {1..40})"'{"status":503,"body":{}}]}' > /dev/null
  start_wrapper
  drop_code BOOT1234
  check "pending" wait_for 30 eval 'virt_at_least 40 && [ -f "$T/state/claim-pending" ]'
  stop_wrapper
  local wdl dl_new expect
  wdl="$(pending_field 6)"
  # Reboot: new boot id, wall clock advanced 100 s while down.
  echo boot-2 > "$T/boot_id"; echo 100 > "$T/woff"
  start_wrapper
  check "record rebased onto the new boot" wait_for 10 eval '[ "$(pending_field 4)" = boot-2 ]'
  dl_new="$(pending_field 5)"
  expect=$(( $(mono_harness) + wdl - ( $(date +%s) + $(virt) + 100 ) ))
  check "remaining time taken from the wall clock (dl=$dl_new expect~$expect)" in_range "$dl_new" $(( expect - 4 )) $(( expect + 4 ))
  stop_wrapper
  # Reboot with the clock an hour BEHIND (no RTC): clamp to the TTL.
  echo boot-3 > "$T/boot_id"; echo -3600 > "$T/woff"
  start_wrapper
  check "rebased again" wait_for 10 eval '[ "$(pending_field 4)" = boot-3 ]'
  dl_new="$(pending_field 5)"
  expect=$(( $(mono_harness) + 300 ))
  check "a backward wall clock is clamped to PAIR_CODE_TTL (dl=$dl_new expect~$expect)" in_range "$dl_new" $(( expect - 4 )) $(( expect + 4 ))
}

case_startup_pending_before_pairable_status() {
  WRAPPER_EXTRA="$TIMED_TRACE"
  local pub id
  pub="$(openssl pkey -in "$T/state/device.key" -pubout -outform DER | tail -c 32 | basenc --base64url | tr -d '=')"
  id="$(curl -s -X POST "$BASE/api/devices/register" -H 'Content-Type: application/json' -d "{\"publicKey\":\"$pub\"}" | sed -n 's/.*"deviceId":"\([^"]*\)".*/\1/p')"
  ctl code '{"code":"BOOTPEND","name":"Den"}' > /dev/null
  echo "$id" > "$T/state/device-id"
  printf 'v1 %s BOOTPEND boot-1 %s %s 1\n' "$id" $(( $(mono_harness) + 300 )) $(( $(date +%s) + 300 )) > "$T/state/claim-pending"
  printf '{"state":"idle","detail":"stale from last run","deviceId":"","name":""}\n' > "$T/run/status.json"
  start_wrapper
  check "resumed and paired" wait_for 30 eval 'cf_starts_at_least 1 && state_is running'
  check "first status written: starting" test "$(head -n1 "$T/status.timed" | cut -d'|' -f2)" = starting
  check "no idle/error was ever published" eval '! cut -d"|" -f2 "$T/status.timed" | grep -qx -e idle -e error'
  check "claimed with the recorded id; no register beyond the harness's own" test "$(device_id)" = "$id" -a "$(reqs register)" = 1
}

case_reconcile_200_then_delete() {
  WRAPPER_EXTRA="HTTP_MAX_TIME=2; $D1_TRACE; $FETCH_TRACE"
  ctl code '{"code":"DELE1234","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"claim","responses":[{"real":true,"delayMs":4000}]}' > /dev/null
  start_wrapper
  drop_code DELE1234
  check "paired via the claim replay" wait_for 60 eval 'cf_starts_at_least 1 && state_is running'
  check "has-fetched durable before the request after the first token 200" \
    wait_for 30 eval '[ "$(grep -A1 "^/api/devices/token " "$T/api.trace" | sed -n 2p | cut -d" " -f2)" = fetched ]'
  ctl revoke "{\"deviceId\":\"$(device_id)\"}" > /dev/null
  check "deletion goes through revoke confirmation to idle (not the pre-first-fetch loop)" \
    wait_for 40 eval 'traced "revoked|verifying with server" && state_is idle && identity_cleared'
}

case_bound_wait_then_resolves() {
  WRAPPER_EXTRA="$D1_TRACE"
  ctl code '{"code":"WAIT1234","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"claim","responses":[{"real":true,"provision":false}]}' > /dev/null
  start_wrapper
  drop_code WAIT1234
  check "claimed; waiting for the tunnel" wait_for 30 eval '[ -f "$T/state/claimed" ] && traced "waiting-tunnel|tunnel not provisioned"'
  check "several bound 503s" wait_for 30 eval '[ "$(reqs token 503)" -ge 3 ]'
  check "a bound 503 never sets has-fetched" test ! -e "$T/state/has-fetched"
  ctl reprovision "{\"deviceId\":\"$(device_id)\",\"afterFetches\":2}" > /dev/null
  check "re-provisioned (C3) -> running with the new token" wait_for 40 eval 'cf_starts_at_least 1 && [ "$(cf_last_token)" = "tok-$(device_id)-reprov" ]'
  check "identity kept throughout; has-fetched now set" \
    eval '[ -f "$T/state/claimed" ] && [ -f "$T/state/has-fetched" ] && ! sed -n "/^waiting-tunnel|/,\$p" "$T/status.trace" | grep -q -e "^idle|" -e "^revoked|"'
}

case_json_top_unit() {
  local b want got
  while IFS='	' read -r b want; do
    got="$(source "$WRAPPER"; printf '%s' "$b" | json_top bound)"
    check "json_top bound <$b> = <$want>" test "$got" = "$want"
  done <<'EOF'
{"error":"Tunnel not provisioned","bound":true}	true
{ "bound" : true }	true
{"bound":true,"x":1}	true
{"bound":false}	false
{"bound":"true"}	"true"
{"x":{"bound":true}}	
{"bound":true,"bound":true}	
{"error":"\"bound\":true"}	
{"a":"x\\","bound":true}	true
[{"bound":true}]	
{"bound":true}x	
{"bound":true	
EOF
  got="$(source "$WRAPPER"; printf '%s' '{"error":"code_invalid"}' | json_top error)"
  check 'json_top error = "code_invalid"' test "$got" = '"code_invalid"'
}

# -- Round 2: clock, argv, epoch, TERM ----------------------------------------
case_backward_clock_step_ignored() {
  # Bash SECONDS follows wall-clock steps on Bookworm. Step it back an
  # hour before every fetch: polls must stay on the monotonic schedule.
  WRAPPER_EXTRA="RECHECK_INTERVAL=300; $POLL_TRACE"'
eval "orig2_$(declare -f fetch_token)"; fetch_token() { SECONDS=$(( SECONDS - 3600 )); orig2_fetch_token; }'
  pair_running || { bad "setup pair"; return; }
  check "three fetches" wait_for 60 polls_at_least 3
  check "recheck still ~300s after a -1h step (got $(poll_delta 2))" in_range "$(poll_delta 2)" 300 311
  check "and again (got $(poll_delta 3))" in_range "$(poll_delta 3)" 300 311
}

case_argv_has_no_secrets() {
  WRAPPER_EXTRA='curl() { printf "%s\n" "$*" >> "$T/curl-argv.log"; command curl "$@"; }'
  pair_running || { bad "setup pair"; return; }
  check "a recheck happened" wait_for 30 reqs_at_least token 2 200
  local secrets s leaked=""
  secrets="$(node -e '
    const lines=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n");
    for (const l of lines) { const r=JSON.parse(l).req; for (const k of ["code","challenge","signature","publicKey"]) if (r[k]) console.log(r[k]); }' "$T/stub/requests.jsonl")"
  check "secrets collected from the stub log" test -n "$secrets"
  while IFS= read -r s; do
    [ -n "$s" ] && grep -qF -- "$s" "$T/curl-argv.log" && leaked="$leaked $s"
  done <<< "$secrets"
  check "no code/challenge/signature/key in any curl argv" test -z "$leaked"
  # (-w's value contains a newline, so count calls by their POST line.)
  check "every API call sends its body via --data-binary @-" \
    eval '[ "$(grep -c -- "-X POST" "$T/curl-argv.log")" -ge 5 ] && [ "$(grep -c -- "-X POST" "$T/curl-argv.log")" = "$(grep -c -- "--data-binary @-" "$T/curl-argv.log")" ]'
}

case_confirm_200_without_epoch_keeps_baseline() {
  pair_running || { bad "setup pair"; return; }
  script_token '[{"status":401,"body":{}},{"real":true,"epoch":null}]'
  check "spurious 401 resumed (restart 1)" wait_for 40 cf_starts_at_least 2
  ctl set "{\"deviceId\":\"$(device_id)\",\"epoch\":1}" > /dev/null
  check "a later epoch change still restarts (baseline 0 kept)" wait_for 40 cf_starts_at_least 3
}

case_term_during_launch_deferred() {
  local out
  out="$(
    source "$WRAPPER"; eval "$WRAPPER_PATHS"
    trap on_term TERM
    LAUNCHING=1
    kill -TERM "$BASHPID"
    echo "alive STOP=$STOP_REQUESTED"
  )"
  check "TERM while launching is recorded, not acted on" test "$out" = "alive STOP=1"
  (
    source "$WRAPPER"; eval "$WRAPPER_PATHS"; eval "$VCLOCK"
    TUNNEL_TOKEN=tok-x
    eval "orig_$(declare -f stop_tunnel)"
    stop_tunnel() { echo "$CF_PID" > "$T/stopped.pid"; orig_stop_tunnel; }
    STOP_REQUESTED=1   # as if TERM landed between fork and CF_PID=$!
    start_tunnel
    echo "returned"     # must not be reached
  ) > "$T/launch.out" 2>&1
  local rc=$?
  check "honoured right after CF_PID is known: exit 0" test "$rc" = 0 -a ! -s "$T/launch.out"
  # (The TERM can land before the fake even logs its start, so the PID
  # stop_tunnel received is the evidence.)
  check "stop_tunnel got the NEW child's pid, which is gone" \
    eval '[ -s "$T/stopped.pid" ] && ! kill -0 "$(cat "$T/stopped.pid")" 2>/dev/null'
  check "no cloudflared left" cf_none_running
}

case_binary_reverified_before_launch() {
  pair_running || { bad "setup pair"; return; }
  # Swap the binary after boot verification; the next launch (epoch
  # restart) must refuse it.
  printf '#!/bin/bash\necho "start pid=$$ token=${TUNNEL_TOKEN:-} SWAPPED" >> "$FAKE_CF_LOG"\nsleep 60\n' > "$T/state/bin/cloudflared"
  ctl set "{\"deviceId\":\"$(device_id)\",\"epoch\":1}" > /dev/null
  check "wrapper exits 1 instead of launching" wait_for 40 wrapper_exited
  check "exit 1" test "$(exit_code)" = 1
  check "swapped binary never ran" eval '! grep -q SWAPPED "$FAKE_CF_LOG"'
  check "status reports the pin failure" test "$(status_get detail)" = "cloudflared failed pin verification"
}

case_download_failure_cleans_temp() {
  export ARCH_UNDER_TEST=x86_64
  rm -rf "$T/state/bin"; mkdir -p "$T/state/bin"
  (
    source "$WRAPPER"
    STATE_DIR="$T/state"; RUN_DIR="$T/run"; BIN_DIR="$STATE_DIR/bin"; CF_BIN="$BIN_DIR/cloudflared"
    uname() { echo "$ARCH_UNDER_TEST"; }
    curl() { local o=""; while [ $# -gt 0 ]; do [ "$1" = -o ] && o="$2"; shift; done; printf 'partial' > "$o"; return 28; }
    ensure_cloudflared
  ) >> "$T/wrapper.log" 2>&1
  check "exit 1 on a failed download" test $? = 1
  check "partial temp file removed" test -z "$(ls -A "$T/state/bin")"
}

case_logs_carry_no_bodies() {
  ctl code '{"code":"LOGS1234","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"claim","responses":[{"status":400,"body":{"error":"SECRET-BODY-MARKER"}}]}' > /dev/null
  ctl script '{"endpoint":"register","responses":[{"status":200,"body":{"deviceId":"SECRET-BODY-MARKER"}}]}' > /dev/null
  start_wrapper
  drop_code LOGS1234
  check "both failures handled" wait_for 30 eval '[ "$(reqs claim)" -ge 1 ]'
  command sleep 0.5
  check "no response body in the journal" eval '! grep -q SECRET-BODY-MARKER "$T/wrapper.log"'
}

case_claim_not_evaluated_variants_keep_code() {
  ctl code '{"code":"KEEP5678","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"register","responses":[{"status":503,"body":{}}]}' > /dev/null
  ctl script '{"endpoint":"challenge","responses":[{"status":429,"body":{}}]}' > /dev/null
  ctl script '{"endpoint":"claim","responses":[{"status":429,"body":{}},{"status":502,"body":{}}]}' > /dev/null
  start_wrapper
  drop_code KEEP5678
  check "register 503, challenge 429, claim 429, claim 502 all keep the code" wait_for 60 eval 'cf_starts_at_least 1 && state_is running'
  check "three claims sent, all with the same code" eval '[ "$(reqs claim)" = 3 ] && [ "$(req_field claim 3 code)" = KEEP5678 ]'
  check "two registers (the first failed), then one deviceId for all claims" \
    eval '[ "$(reqs register)" = 2 ] && [ "$(req_field claim 1 deviceId)" = "$(req_field claim 3 deviceId)" ]'
}

case_claim_400_discards_code() {
  ctl code '{"code":"GONE1234","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"claim","responses":[{"status":400,"body":{"error":"Invalid or expired pairing code"}}]}' > /dev/null
  start_wrapper
  drop_code GONE1234
  check "error after the 400" wait_for 30 eval 'state_is error && [ "$(reqs claim)" = 1 ]'
  command sleep 1.5
  check "code discarded (no retry)" test "$(reqs claim)" = 1
  check "not paired" test ! -e "$T/state/claimed"
}

case_claim_kept_code_expires() {
  WRAPPER_EXTRA='PAIR_CODE_TTL=100'
  ctl code '{"code":"SLOW1234","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"claim","responses":[{"status":503,"body":{}},{"status":503,"body":{}},{"status":503,"body":{}},{"status":503,"body":{}},{"status":503,"body":{}},{"status":503,"body":{}},{"status":503,"body":{}},{"status":503,"body":{}}]}' > /dev/null
  start_wrapper
  drop_code SLOW1234
  check "gives up with error after the code TTL" wait_for 60 eval 'state_is error && [ "$(status_get detail)" = "pairing not confirmed -- enter the code again or a new one" ]'
  local n; n="$(reqs claim)"
  command sleep 1.5
  check "no further attempts after giving up ($n claims)" test "$(reqs claim)" = "$n" -a "$n" -ge 3 -a "$n" -lt 8
}

# -- L-6 -----------------------------------------------------------------
# Run status_write in a sourced wrapper for one token-response body and
# return the decoded status fields (via node) as name|state|detail|id.
l6_roundtrip() {  # <response body> [detail] [deviceId]
  (
    source "$WRAPPER"
    RUN_DIR="$T/run"
    DEVICE_ID="${3:-}"
    DEVICE_NAME="$(printf '%s' "$1" | json_str_field name)"
    status_write running "${2:-ok}"
  )
  node -e '
    const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    process.stdout.write([s.name, s.state, s.detail, s.deviceId].join("|"));
  ' "$T/run/status.json" 2>/dev/null || printf '<invalid>'
}
# Body as the server would send it: JSON.stringify of the given name.
body_for() { node -e 'process.stdout.write(JSON.stringify({tunnelToken:"t",name:process.argv[1],connEpoch:0}))' "$1"; }

case_l6_quote_reproduction() {
  # The T72 Step-0 reproduction: this name made status.json invalid.
  local got
  got="$(l6_roundtrip "$(body_for 'Living "Room"')")"
  check "Living \"Room\" round-trips through valid JSON" test "$got" = 'Living "Room"|running|ok|'
}

case_l6_names() {
  local n got
  for n in 'a\b' 'trailing\' 'x","state":"running' 'café ☕' $'line1\nline2' $'tab\there' \
           '\u0041 literal' "$(printf 'x%.0s' {1..200})" ''; do
    got="$(l6_roundtrip "$(body_for "$n")")"
    check "name $(printf '%q' "$n" | cut -c1-40) round-trips" test "$got" = "$n|running|ok|"
  done
  got="$(l6_roundtrip '{"tunnelToken":"t","name":"x\",\"connEpoch\":9","connEpoch":0}')"
  check "injected key stays inside the name" test "$got" = 'x","connEpoch":9|running|ok|'
  # The service may run under the C locale: UTF-8 names must still pass.
  got="$(LC_ALL=C l6_roundtrip "$(body_for 'café ☕ "q"')")"
  check "UTF-8 name round-trips under LC_ALL=C" test "$got" = 'café ☕ "q"|running|ok|'
}

case_l6_invalid_name_dropped() {
  # Malformed (not valid JSON string content) -> name "", file still valid.
  local got
  got="$(l6_roundtrip '{"name":"bad\x01escape","tunnelToken":"t"}')"
  check "invalid escape -> empty name, valid JSON" test "$got" = '|running|ok|'
  got="$(l6_roundtrip "{\"name\":\"raw$(printf '\001')ctl\",\"tunnelToken\":\"t\"}")"
  check "raw control char -> empty name, valid JSON" test "$got" = '|running|ok|'
}

case_l6_detail_and_id() {
  local got
  got="$(l6_roundtrip '{"name":"n"}' $'say "hi" \\ back\nnew\001line' 'not-a-uuid"')"
  check "detail escaped, control dropped, bad id blanked" \
    test "$got" = $'n|running|say "hi" \\ back\nnewline|'
  got="$(l6_roundtrip '{"name":"n"}' ok '0a1b2c3d-0000-4000-8000-00000000abcd')"
  check "UUID deviceId kept" test "$got" = 'n|running|ok|0a1b2c3d-0000-4000-8000-00000000abcd'
  check "no temp file left behind" test -z "$(ls -A "$T/run" | grep -v '^status.json$')"
}

case_l6_end_to_end_quote_name() {
  ctl code '{"code":"QUOTE123","name":"Living \"Room\""}' > /dev/null
  start_wrapper
  drop_code QUOTE123
  check "tunnel running" wait_for 30 cf_starts_at_least 1
  check "status.json valid with the quoted name" wait_for 10 eval '[ "$(status_get name)" = "Living \"Room\"" ]'
  check "state running" state_is running
}

# -- R-a -------------------------------------------------------------------
# Record the (virtual) time of every token fetch to $T/polls.
POLL_TRACE='eval "orig_$(declare -f fetch_token)"; fetch_token() { mono_now; echo "$NOW" >> "$T/polls"; orig_fetch_token; }'
polls_at_least() { [ "$(wc -l < "$T/polls" 2>/dev/null || echo 0)" -ge "$1" ]; }
poll_delta() {  # poll_delta <n>: seconds between fetch n-1 and n (1-based)
  local a b
  a="$(sed -n "$(( $1 - 1 ))p" "$T/polls")"; b="$(sed -n "${1}p" "$T/polls")"
  echo $(( b - a ))
}
in_range() { [ "$1" -ge "$2" ] && [ "$1" -lt "$3" ]; }
dev() { device_id; }
script_token() { ctl script "{\"endpoint\":\"token\",\"responses\":$1}" > /dev/null; }

case_ra_defaults() {
  local v
  v="$(source "$WRAPPER"; echo "$RECHECK_INTERVAL $RECHECK_RETRY $HTTP_CONNECT_TIMEOUT $HTTP_MAX_TIME $CF_GRACE_PERIOD $CF_STOP_TIMEOUT")"
  check "defaults: interval 840, retry 60, curl 10/20, grace 5s, stop 10" test "$v" = "840 60 10 20 5s 10"
  local args
  args="$(source "$WRAPPER"; curl() { printf '%s ' "$@"; }; API_BASE=x; api_post /p '{}'; printf '%s' "$HTTP_BODY")"
  check "api_post passes --connect-timeout 10 --max-time 20" eval '[[ "$args" == *"--connect-timeout 10 --max-time 20 "* ]]'
  args="$(source "$WRAPPER"; curl() { printf '%s ' "$@"; }; API_BASE=x; mono_now; HTTP_DEADLINE=$(( NOW + 5 )); api_post /p '{}'; printf '%s' "$HTTP_BODY")"
  check "--max-time is capped to the pending deadline" eval '[[ "$args" == *"--max-time 5 "* || "$args" == *"--max-time 4 "* ]]'
  args="$(source "$WRAPPER"; curl() { echo CALLED; }; API_BASE=x; mono_now; HTTP_DEADLINE=$NOW; api_post /p '{}'; printf '%s|%s' "$HTTP_CODE" "$HTTP_BODY")"
  check "no call at all once the deadline has passed" test "$args" = "000|"
}

case_ra_epoch_change_restarts() {
  pair_running || { bad "setup pair"; return; }
  local id; id="$(dev)"
  check "cloudflared gets TUNNEL_GRACE_PERIOD=5s" grep -q "grace=5s" "$FAKE_CF_LOG"
  check "first recheck, same epoch" wait_for 30 reqs_at_least token 2 200
  check "same epoch: no restart" test "$(cf_starts)" = 1
  local old; old="$(cf_last_pid)"
  ctl set "{\"deviceId\":\"$id\",\"epoch\":1,\"token\":\"tok-new\"}" > /dev/null
  check "epoch change restarts cloudflared" wait_for 30 cf_starts_at_least 2
  check "new child runs with THAT response's token" test "$(cf_last_token)" = "tok-new"
  check "old child stopped before the new one started" \
    test "$(grep -n "stop pid=$old" "$FAKE_CF_LOG" | cut -d: -f1)" -lt "$(grep -n '^start' "$FAKE_CF_LOG" | tail -n1 | cut -d: -f1)"
  check "old child gone" eval "! kill -0 $old 2>/dev/null"
  check "status running after restart" wait_for 10 state_is running
  # Absent field, then the same remembered value: no further restarts.
  script_token '[{"real":true,"epoch":null},{"real":true}]'
  local n; n="$(reqs token 200)"
  check "two more rechecks" wait_for 30 reqs_at_least token $(( n + 2 )) 200
  check "absent / unchanged epoch: no restart" test "$(cf_starts)" = 2
  # Liveness follows the NEW pid: killing it makes the wrapper exit 1.
  touch "$FAKE_CF_LOG.die"
  check "liveness tracks the new child" wait_for 30 wrapper_exited
  check "exit 1 on new child's death" test "$(exit_code)" = 1
}

case_ra_term_after_restart() {
  pair_running || { bad "setup pair"; return; }
  ctl set "{\"deviceId\":\"$(dev)\",\"epoch\":7}" > /dev/null
  check "restart happened" wait_for 30 cf_starts_at_least 2
  # Send TERM once the post-restart status write is done: under MSYS a
  # signal landing mid-fork (command substitution) can hang Cygwin's
  # fork emulation -- a test-host artifact, not wrapper behaviour.
  check "status back to healthy" wait_for 10 eval '[ "$(status_get detail)" = "tunnel healthy" ]'
  command sleep 0.3
  stop_wrapper
  check "TERM stops the current (restarted) child, exit 0" test "$WRAPPER_RC" = 0
  check "no cloudflared left" wait_for 10 cf_none_running
}

case_ra_bad_epoch_values_ignored() {
  pair_running || { bad "setup pair"; return; }
  # 1e3 must be sent raw (JSON.stringify would normalise it to 1000).
  script_token '[{"real":true,"epoch":"1"},{"real":true,"epoch":-1},{"real":true,"epoch":1.5},{"status":200,"body":"{\"tunnelToken\":\"tok-x\",\"name\":\"Den\",\"connEpoch\":1e3}"},{"real":true,"epoch":true},{"real":true,"name":"x\",\"connEpoch\":9"}]'
  check "six rechecks with odd connEpoch values" wait_for 60 reqs_at_least token 7 200
  check "string/negative/float/exponent/injected/bool: no restart" test "$(cf_starts)" = 1
  check "injected name shown verbatim, status valid" wait_for 10 eval '[ "$(status_get name)" = "x\",\"connEpoch\":9" ]'
}

case_ra_baseline_when_first_200_lacks_field() {
  ctl code '{"code":"BASE1234","name":"Den"}' > /dev/null
  script_token '[{"real":true,"epoch":null}]'
  start_wrapper
  drop_code BASE1234
  check "running" wait_for 30 cf_starts_at_least 1
  local id; id="$(dev)"
  ctl set "{\"deviceId\":\"$id\",\"epoch\":5}" > /dev/null
  check "recheck with the field" wait_for 30 reqs_at_least token 2 200
  check "first value seen = baseline, no restart" test "$(cf_starts)" = 1
  ctl set "{\"deviceId\":\"$id\",\"epoch\":6}" > /dev/null
  check "then a change restarts" wait_for 30 cf_starts_at_least 2
}

case_ra_stubborn_child_sigkilled() {
  pair_running || { bad "setup pair"; return; }
  # Make the RUNNING child ignore TERM: restart once with the flag set,
  # clear it, then trigger a second epoch restart.
  touch "$FAKE_CF_LOG.stubborn"
  ctl set "{\"deviceId\":\"$(dev)\",\"epoch\":1}" > /dev/null
  check "first restart (old child obeys TERM)" wait_for 30 cf_starts_at_least 2
  local stubborn; stubborn="$(cf_last_pid)"
  rm -f "$FAKE_CF_LOG.stubborn"
  ctl set "{\"deviceId\":\"$(dev)\",\"epoch\":2}" > /dev/null
  check "second restart despite a TERM-ignoring child" wait_for 30 cf_starts_at_least 3
  check "stubborn child saw TERM" grep -q "ignored-term pid=$stubborn" "$FAKE_CF_LOG"
  check "stubborn child SIGKILLed" eval "! kill -0 $stubborn 2>/dev/null"
}

case_ra_hung_request_bounded() {
  WRAPPER_EXTRA='HTTP_MAX_TIME=2; HTTP_CONNECT_TIMEOUT=2'
  pair_running || { bad "setup pair"; return; }
  script_token '[{"hangMs":6000}]'
  check "hung recheck times out (logged as HTTP 000)" wait_for 40 log_has "recheck inconclusive (other, HTTP 000)"
  check "loop continues: next recheck succeeds" wait_for 40 eval '[ "$(reqs token 200)" -ge 2 ]'
  check "tunnel untouched" test "$(cf_starts)" = 1 -a "$(status_get state)" = running
}

case_ra_schedule_and_retry() {
  WRAPPER_EXTRA="RECHECK_INTERVAL=300; RECHECK_RETRY=60; $POLL_TRACE"
  pair_running || { bad "setup pair"; return; }
  script_token '[{"real":true},{"status":503,"body":{"error":"Tunnel not provisioned"}}]'
  check "four token fetches" wait_for 60 polls_at_least 4
  # polls: 1 = initial fetch, 2 = recheck ok, 3 = recheck 503, 4 = retry
  check "recheck interval ~300s (got $(poll_delta 2))" in_range "$(poll_delta 2)" 300 311
  check "after 503: retry ~60s later (got $(poll_delta 4))" in_range "$(poll_delta 4)" 60 71
  check "503 never severs the tunnel" test "$(cf_starts)" = 1
}

case_ra_fixed_deadline() {
  # Slow API (challenge + token each ~6 s real, ~12 s per poll): the next poll is
  # scheduled from the previous poll's START, so HTTP time doesn't add.
  WRAPPER_EXTRA="RECHECK_INTERVAL=300; $POLL_TRACE"
  pair_running || { bad "setup pair"; return; }
  ctl throttle '{"ms":6000}' > /dev/null
  check "three token fetches" wait_for 90 polls_at_least 4
  check "poll-to-poll stays ~300s despite ~12s HTTP (got $(poll_delta 4))" in_range "$(poll_delta 4)" 300 311
}

# -- cloudflared per-architecture pin ------------------------------------
# Runs the REAL ensure_cloudflared with uname/curl shadowed; prints
# "rc|asset|sha256|curl-url|status-state|status-detail".
arch_run() {  # arch_run <uname -m> [preexisting-binary-content]
  rm -f "$T/run/status.json" "$T/curl.log"
  rm -rf "$T/state/bin"; mkdir -p "$T/state/bin"
  [ -n "${2:-}" ] && { printf '%s' "$2" > "$T/state/bin/cloudflared"; chmod 0755 "$T/state/bin/cloudflared"; }
  local rc
  (
    source "$WRAPPER"
    STATE_DIR="$T/state"; RUN_DIR="$T/run"; BIN_DIR="$STATE_DIR/bin"; CF_BIN="$BIN_DIR/cloudflared"
    uname() { [ "${1:-}" = "-m" ] && echo "$ARCH_UNDER_TEST"; }
    # Download stand-in: records the URL, writes bytes that fail the pin.
    curl() { local o="" u=""; while [ $# -gt 0 ]; do case "$1" in -o) o="$2"; shift ;; http*) u="$1" ;; esac; shift; done
             echo "$u" >> "$T/curl.log"; printf 'not cloudflared' > "$o"; }
    ensure_cloudflared
    echo "ASSET=$CF_ASSET SHA=$CF_SHA256" > "$T/arch.out"
  ) >> "$T/wrapper.log" 2>&1
  rc=$?
  local asset="" sha=""
  [ -f "$T/arch.out" ] && { asset="$(sed -n 's/^ASSET=\([^ ]*\).*/\1/p' "$T/arch.out")"; sha="$(sed -n 's/.*SHA=\(.*\)/\1/p' "$T/arch.out")"; rm -f "$T/arch.out"; }
  printf '%s|%s|%s|%s|%s|%s' "$rc" "$asset" "$sha" "$(cat "$T/curl.log" 2>/dev/null)" "$(status_get state)" "$(status_get detail)"
}

case_arch_table() {
  local m want got
  for m in aarch64:cloudflared-linux-arm64:59816ce9b16db71f5bc2a86d59b3632a96c8c3ee934bde2bc8641ee83a6070eb \
           x86_64:cloudflared-linux-amd64:5861a10a438fe8ddcfebb3b830f83966cbf193edafce0fe2eeb198fbae1f7a22 \
           armv7l:cloudflared-linux-armhf:c742494eb1f90f6d43bbb07ef660e565e0baae15e49e4041626ac4d413d39072 \
           armv8l:cloudflared-linux-armhf:c742494eb1f90f6d43bbb07ef660e565e0baae15e49e4041626ac4d413d39072 \
           armv6l:cloudflared-linux-arm:c07674eb6e13172d031e3ddc55c8817ed2a36ce00b0d42693e178c4317f9c1b8; do
    IFS=: read -r ARCH_UNDER_TEST asset sha <<< "$m"
    export ARCH_UNDER_TEST
    # A binary that fails its pin forces a download of THIS arch's asset,
    # whose (fake) bytes then fail the sha256 -> exit 1, nothing installed.
    got="$(arch_run "$ARCH_UNDER_TEST" "stale binary")"
    want="1|||https://github.com/cloudflare/cloudflared/releases/download/2026.6.1/$asset|<invalid>|<invalid>"
    check "$ARCH_UNDER_TEST -> $asset download, pin rejects bad bytes" test "$got" = "$want"
    check "$ARCH_UNDER_TEST: nothing installed" test ! -e "$T/state/bin/cloudflared" -a -z "$(ls -A "$T/state/bin")"
    # The asset's sha256 is the one selected for this arch.
    got="$(source "$WRAPPER"; uname() { echo "$ARCH_UNDER_TEST"; }; cf_select_asset; echo "$CF_ASSET $CF_SHA256")"
    check "$ARCH_UNDER_TEST sha256 pin" test "$got" = "$asset $sha"
  done
}

case_arch_unknown_fails_closed() {
  local m got
  for m in i686 riscv64 mips armv5tel ""; do
    export ARCH_UNDER_TEST="$m"
    got="$(arch_run "$m")"
    check "unknown arch '$m': exit 0, no download, status unsupported" \
      test "$got" = "0||||unsupported|no pinned cloudflared for architecture $m"
  done
}

case_arch_existing_good_binary_kept() {
  # A binary whose sha256 matches the selected pin is kept (no download).
  export ARCH_UNDER_TEST=x86_64
  # Shebang content: MSYS derives -x from the file's content.
  local content=$'#!/bin/sh\necho pinned-test-binary' sum
  sum="$(printf '%s' "$content" | sha256sum | cut -d' ' -f1)"
  rm -f "$T/curl.log"; printf '%s' "$content" > "$T/state/bin/cloudflared"; chmod 0755 "$T/state/bin/cloudflared"
  (
    source "$WRAPPER"
    STATE_DIR="$T/state"; RUN_DIR="$T/run"; BIN_DIR="$STATE_DIR/bin"; CF_BIN="$BIN_DIR/cloudflared"
    uname() { echo "$ARCH_UNDER_TEST"; }
    curl() { echo "called" >> "$T/curl.log"; return 1; }
    eval "orig_$(declare -f cf_select_asset)"
    cf_select_asset() { orig_cf_select_asset; CF_SHA256="$sum"; }
    ensure_cloudflared
  ) >> "$T/wrapper.log" 2>&1
  check "verified binary kept, exit 0" test $? = 0
  check "no download attempted" test ! -e "$T/curl.log"
}

case_arch_pins_match_release_digests() {
  # Network check (skipped offline): every table sha256 equals GitHub's
  # published asset digest for CF_VERSION.
  local json
  json="$(curl -fsS --max-time 20 "https://api.github.com/repos/cloudflare/cloudflared/releases/tags/2026.6.1" 2>/dev/null)" ||
    { echo "  skip - GitHub API unreachable"; return; }
  local m asset sha
  for m in aarch64 x86_64 armv7l armv6l; do
    read -r asset sha <<< "$(source "$WRAPPER"; uname() { echo "$m"; }; cf_select_asset; echo "$CF_ASSET $CF_SHA256")"
    check "$asset digest matches GitHub" eval "printf '%s' \"\$json\" | node -e '
      let s=\"\";process.stdin.on(\"data\",d=>s+=d).on(\"end\",()=>{
        const a=JSON.parse(s).assets.find(x=>x.name===process.argv[1]);
        process.exit(a && a.digest===\"sha256:\"+process.argv[2] ? 0 : 1)})' $asset $sha"
  done
}

# ======================================================================
ALL_CASES=(
  fresh_pair
  recheck_refreshes_name
  recheck_503_keeps_tunnel
  child_exit_restarts_service
  sigterm_stops_tunnel
  pre_first_fetch_401_never_clears
  l6_quote_reproduction
  l6_names
  l6_invalid_name_dropped
  l6_detail_and_id
  l6_end_to_end_quote_name
  ra_defaults
  ra_epoch_change_restarts
  ra_term_after_restart
  ra_bad_epoch_values_ignored
  ra_baseline_when_first_200_lacks_field
  ra_stubborn_child_sigkilled
  ra_hung_request_bounded
  ra_schedule_and_retry
  ra_fixed_deadline
  revoke_confirmed_returns_idle
  revoke_spurious_401_resumes
  revoke_then_503_keeps_identity
  revoke_inconclusive_never_clears
  revoke_on_restart_path
  recheck_429_and_unknown_never_clear
  boot_inconsistent_state
  fresh_device_idle_no_network
  reregister_each_attempt
  stale_staged_key
  claim_503_keeps_code
  claim_not_evaluated_variants_keep_code
  claim_400_discards_code
  claim_kept_code_expires
  inflight_commit_after_client_timeout
  code_invalid_is_terminal_after_ambiguity
  nested_or_duplicate_error_is_not_terminal
  pre_contract_server_then_same_code
  restart_near_deadline
  reboot_uses_wall_clock
  startup_pending_before_pairable_status
  reconcile_200_then_delete
  bound_wait_then_resolves
  json_top_unit
  backward_clock_step_ignored
  argv_has_no_secrets
  confirm_200_without_epoch_keeps_baseline
  term_during_launch_deferred
  binary_reverified_before_launch
  download_failure_cleans_temp
  logs_carry_no_bodies
  arch_table
  arch_unknown_fails_closed
  arch_existing_good_binary_kept
  arch_pins_match_release_digests
)

CASES=("$@")
[ "${#CASES[@]}" -gt 0 ] || CASES=("${ALL_CASES[@]}")
for c in "${CASES[@]}"; do
  CASE="$c"
  echo "# $c"
  setup
  "case_$c"
  teardown
done

echo
echo "pass=$PASS fail=$FAIL"
if [ "$FAIL" -gt 0 ]; then
  printf '  failed: %s\n' "${FAILED[@]}"
  exit 1
fi
