#!/bin/bash
# T72 harness for plugin/litgui-tunnel-wrapper.sh -- no device needed.
#
# Each case runs the REAL wrapper (sourced; main() called in a subshell)
# against tests/plugin/stub-api.mjs, with tests/plugin/fake-cloudflared
# as the tunnel binary. Paths are redirected into a scratch dir; `sleep`
# is shadowed with a short real sleep that advances bash's SECONDS by
# the requested amount (virtual time), so 60 s confirmations and 15 min
# windows run in milliseconds. Assertions read the stub's request log,
# the fake cloudflared log, the state files and status.json.
#
#   bash tests/plugin/wrapper.test.sh [case ...]
# Needs: bash, node, curl, openssl (ed25519), basenc, sha256sum.
set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WRAPPER="$(cd "$HERE/../.." && pwd)/plugin/litgui-tunnel-wrapper.sh"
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
  mkdir -p "$T/state/bin" "$T/pair" "$T/run" "$T/stub"
  node "$HERE/stub-api.mjs" "$T/stub" &
  STUB_PID=$!
  local i
  for (( i=0; i<100; i++ )); do [ -s "$T/stub/port" ] && break; command sleep 0.05; done
  BASE="http://127.0.0.1:$(cat "$T/stub/port")"
  echo "$BASE" > "$T/state/api-base"
  openssl genpkey -algorithm ed25519 -out "$T/state/device.key" 2>/dev/null
  cp "$HERE/fake-cloudflared" "$T/state/bin/cloudflared"
  chmod 0755 "$T/state/bin/cloudflared"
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
    kill "$p" 2>/dev/null || true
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
# WRAPPER_EXTRA: shell code evaluated after sourcing (per-case overrides).
start_wrapper() {
  (
    # shellcheck source=/dev/null
    source "$WRAPPER"
    STATE_DIR="$T/state"; PAIR_DIR="$T/pair"; RUN_DIR="$T/run"
    BIN_DIR="$STATE_DIR/bin"; CF_BIN="$BIN_DIR/cloudflared"
    API_BASE_FILE="$STATE_DIR/api-base"; DEVICE_ID_FILE="$STATE_DIR/device-id"
    KEY_FILE="$STATE_DIR/device.key"; CLAIMED_FLAG="$STATE_DIR/claimed"
    FETCHED_FLAG="$STATE_DIR/has-fetched"
    RECHECK_INTERVAL=20
    ensure_cloudflared() { :; }
    sleep() { command sleep 0.05; SECONDS=$(( SECONDS + ${1%%.*} )); }
    eval "$WRAPPER_EXTRA"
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
}

case_revoke_exits() {
  pair_running || { bad "setup pair"; return; }
  ctl revoke "{\"deviceId\":\"$(device_id)\"}" > /dev/null
  check "wrapper exits on revoke" wait_for 30 wrapper_exited
  check "exit 0" test "$(exit_code)" = 0
  check "status revoked" state_is revoked
  check "cloudflared stopped" cf_none_running
}

# ======================================================================
ALL_CASES=(
  fresh_pair
  recheck_refreshes_name
  recheck_503_keeps_tunnel
  child_exit_restarts_service
  sigterm_stops_tunnel
  pre_first_fetch_401_never_clears
  revoke_exits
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
