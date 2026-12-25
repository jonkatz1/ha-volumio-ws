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

# Git Bash on Windows creates symlinks (the AI token, the pairing drop)
# only when MSYS=winsymlinks:sys is set at the ROOT of the process tree:
# relaunch once through node.
if [ "$(uname -o 2>/dev/null)" = "Msys" ] && [ -z "${LITGUI_SYMLINK_RELAUNCHED:-}" ]; then
  exec node -e '
    const r = require("child_process").spawnSync(process.argv[1], process.argv.slice(2),
      { stdio: "inherit", env: { ...process.env, MSYS: "winsymlinks:sys", LITGUI_SYMLINK_RELAUNCHED: "1" } });
    process.exit(r.status === null ? 1 : r.status);' "$BASH" "${BASH_SOURCE[0]}" "$@"
fi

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
  mkdir -p "$T/state/bin" "$T/pair" "$T/run" "$T/stub" "$T/conf" "$T/ai"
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
  # stdin, not argv: scripted bodies can exceed the command-line limit
  printf '%s' "$data" | curl -s -X POST "$BASE/__ctl/$1" -H 'Content-Type: application/json' --data-binary @-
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

# fsync shim. MSYS cannot fsync a file through the read-only descriptor
# coreutils `sync FILE` opens (Linux can), so sync "succeeds" here unless
# a fault is injected: $T/fault.sync holds how many calls must fail.
# $T/fault.sync.match (optional) limits the fault to paths containing it.
SYNC_SHIM='sync() {
  local n=0 m=""
  [ -s "$T/fault.sync" ] && n="$(cat "$T/fault.sync")"
  [ -s "$T/fault.sync.match" ] && m="$(cat "$T/fault.sync.match")"
  if [ "$n" -gt 0 ] && { [ -z "$m" ] || [[ "$*" == *"$m"* ]]; }; then
    echo $(( n - 1 )) > "$T/fault.sync"; echo "sync FAILED $*" >> "$T/sync.log"; return 1
  fi
  echo "sync $*" >> "$T/sync.log"; return 0
}'
# Record, at each /claim dispatch, the device-id file and the claim
# record exactly as they are on disk at that moment.
CLAIM_DISPATCH_TRACE='eval "origd_$(declare -f api_post)"; api_post() { if [ "$1" = /api/devices/claim ]; then echo "$(cat "$DEVICE_ID_FILE" 2>/dev/null) | $(cat "$CLAIM_FILE" 2>/dev/null)" >> "$T/dispatch.log"; fi; origd_api_post "$@"; }'

# Point a sourced wrapper at the scratch dir.
WRAPPER_PATHS='STATE_DIR="$T/state"; PAIR_DIR="$T/pair"; RUN_DIR="$T/run"
BIN_DIR="$STATE_DIR/bin"; CF_BIN="$BIN_DIR/cloudflared"; CF_SHA256="$FAKE_SHA"
API_BASE_FILE="$T/conf/api-base"; DEVICE_ID_FILE="$STATE_DIR/device-id"
KEY_FILE="$STATE_DIR/device.key"; CLAIMED_FLAG="$STATE_DIR/claimed"
FETCHED_FLAG="$STATE_DIR/has-fetched"; CLAIM_FILE="$STATE_DIR/claim"
ORIGIN_FILE="$STATE_DIR/api-origin"; BOOT_ID_FILE="$T/boot_id"
LEGACY_API_BASE_FILE="$STATE_DIR/api-base"; STORE_FILE="$STATE_DIR/store"
AI_DIR="$T/ai"; AI_TOKEN_FILE="$AI_DIR/token"'

# WRAPPER_EXTRA: shell code evaluated after sourcing (per-case overrides).
start_wrapper() {
  (
    # shellcheck source=/dev/null
    source "$WRAPPER"
    eval "$WRAPPER_PATHS"
    RECHECK_INTERVAL=20
    ensure_cloudflared() { :; }
    eval "$VCLOCK"
    eval "$SYNC_SHIM"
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
# As index.js writes it: a symlink whose target text is the code, tagged
# with the API base it was entered for (default: the current api-base).
# To run cases against an older wrapper (WRAPPER_UNDER_TEST): DROP_FILE=1
# writes the same text as a file, DROP_UNTAGGED=1 the pre-round-7 format.
drop_code() {
  local base="${2:-$(head -n1 "$T/conf/api-base")}"
  if [ "${DROP_UNTAGGED:-0}" = 1 ]; then printf '%s\n' "$1" > "$T/pair/code"
  elif [ "${DROP_FILE:-0}" = 1 ]; then printf 'origin %s\n%s\n' "$base" "$1" > "$T/pair/code"
  else ln -s "origin $base"$'\n'"$1" "$T/pair/code"; fi
}
no_drop() { [ ! -e "$T/pair/code" ] && [ ! -L "$T/pair/code" ]; }
# Hand-seeded identity/record from a T72 install: its origin is recorded.
seed_origin() { echo "$BASE" > "$T/state/api-origin"; }
# A field of a fresh challenge 200 from the stub; the stub's store id now,
# and as first generated (cached per case).
challenge_field() {
  curl -s -X POST "$BASE/api/devices/challenge" -H 'Content-Type: application/json' \
    -d '{"deviceId":"00000000-0000-4000-8000-000000000001"}' |
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(String(JSON.parse(s)[process.argv[1]]??"")))' "$1"
}
stub_store() { challenge_field store; }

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

case_pre_t72_never_fetched_401_confirm_idle() {
  # Round 7 (GLM): paired before T72 (empty claimed marker), never
  # fetched, row deleted. The marker naming the loaded id arms
  # has-fetched at load, so the 401 goes through the two-401
  # confirmation to idle (round 6 looped on "401 pre-first-fetch").
  echo "00000000-0000-4000-8000-000000000000" > "$T/state/device-id"
  touch "$T/state/claimed"
  seed_origin
  start_wrapper
  check "marker rebound and has-fetched armed at load" wait_for 20 eval 'log_has "Pre-T72 claimed marker" && [ -f "$T/state/has-fetched" ]'
  check "401, confirmed 401 -> idle, identity cleared" wait_for 40 eval 'state_is idle && log_has "Revoke CONFIRMED" && identity_cleared'
  check "two token 401s, no tunnel" eval '[ "$(reqs token 401)" = 2 ] && [ "$(cf_starts)" = 0 ]'
  check "never the pre-first-fetch loop" eval '! log_has "401 before first fetch"'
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

# A linked player takes no code, and one that is there anyway is not used after the link has ended.
case_t59_revoke_discards_waiting_code() {
  ctl code '{"code":"OLDCODE1","name":"Den"}' > /dev/null
  pair_running || { bad "setup pair"; return; }
  check "linked: status says so" test "$(status_get claimed)" = true
  drop_code OLDCODE1
  ctl revoke "{\"deviceId\":\"$(device_id)\"}" > /dev/null
  check "back to idle" wait_for 40 state_is idle
  check "no longer linked: status says so" test "$(status_get claimed)" = false
  check "waiting code deleted" no_drop
  local at; at="$(status_get unlinked)"
  check "when it ended: this boot, its uptime (got $at)" eval '[ "${at%% *}" = boot-1 ] && in_range "${at#* }" $(( $(mono_harness) - 30 )) "$(mono_harness)"'
  command sleep 2
  check "never claimed with it" eval 'state_is idle && [ "$(reqs claim)" = 1 ] && [ "$(reqs register)" = 1 ]'
  stop_wrapper
  start_wrapper
  check "the service restarted: the time stays" wait_for 30 eval 'state_is idle && [ "$(status_get unlinked)" = "$at" ]'
  ctl code '{"code":"NEWCODE2","name":"Den"}' > /dev/null
  drop_code NOTVALID
  check "a refused code: the time stays" wait_for 30 eval 'state_is error && [ "$(status_get unlinked)" = "$at" ]'
  drop_code NEWCODE2
  check "linked again: gone, for a later start too" wait_for 30 eval 'state_is running && [ -z "$(status_get unlinked)" ] && [ ! -e "$T/run/unlinked" ]'
}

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
  seed_origin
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
claim_field() { awk -v f="$1" '{print $f}' "$T/state/claim" 2>/dev/null; }
timed_first() { grep -F -- "|$1" "$T/status.timed" | head -n1 | cut -d'|' -f1; }
virt() { cat "$T/voff" 2>/dev/null || echo 0; }
virt_at_least() { [ "$(virt)" -ge "$1" ]; }
mono_harness() { local up rest; read -r up rest < /proc/uptime; echo $(( ${up%.*} + $(virt) )); }

case_inflight_commit_after_client_timeout() {
  # The server commits 4 s after the claim ARRIVES; the client gives up
  # at 2 s. A token probe at that moment would have said 401. The retry
  # (same id + code) commits or replays (C1); the late original then
  # replays read-only. Either way: one binding, ours.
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
  check "pending record cleared, claimed durable" test ! -e "$T/state/claim" -a -f "$T/state/claimed"
}

case_code_invalid_is_terminal_after_ambiguity() {
  WRAPPER_EXTRA="$D1_TRACE"
  ctl code '{"code":"TERM1234","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"claim","responses":[{"status":503,"body":{}},{"status":400,"body":{"error":"auth_failed"}},{"status":400,"body":{"error":"code_invalid"}}]}' > /dev/null
  start_wrapper
  drop_code TERM1234
  check "auth_failed after ambiguity retried, code_invalid ended it" wait_for 30 eval 'state_is error && [ "$(reqs claim)" = 3 ]'
  check "error names the HTTP status" test "$(status_get detail)" = "claim failed HTTP 400"
  check "pending record dropped" test ! -e "$T/state/claim"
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
  check "expired claim remembered (same record, state expired)" test "$(claim_field 2)" = expired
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
  check "retrying for 60+ virtual seconds" wait_for 40 eval 'virt_at_least 60 && [ "$(claim_field 2)" = pending ]'
  local dl_before t0
  dl_before="$(claim_field 7)"
  t0="$(timed_first "claiming|code received")"
  stop_wrapper
  rm -f "$T/run/status.json"
  start_wrapper
  check "resumed, deadline unchanged by the restart" wait_for 10 eval '[ "$(claim_field 7)" = "$dl_before" ] && log_has "Resuming the pending claim"'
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
  check "pending" wait_for 30 eval 'virt_at_least 40 && [ "$(claim_field 2)" = pending ]'
  stop_wrapper
  local wdl dl_new expect
  wdl="$(claim_field 8)"
  # Reboot: new boot id, wall clock advanced 100 s while down.
  echo boot-2 > "$T/boot_id"; echo 100 > "$T/woff"
  start_wrapper
  check "record rebased onto the new boot" wait_for 10 eval '[ "$(claim_field 6)" = boot-2 ]'
  dl_new="$(claim_field 7)"
  expect=$(( $(mono_harness) + wdl - ( $(date +%s) + $(virt) + 100 ) ))
  check "remaining time taken from the wall clock (dl=$dl_new expect~$expect)" in_range "$dl_new" $(( expect - 4 )) $(( expect + 4 ))
  stop_wrapper
  # Reboot with the clock an hour BEHIND (no RTC): clamp to the TTL.
  echo boot-3 > "$T/boot_id"; echo -3600 > "$T/woff"
  start_wrapper
  check "rebased again" wait_for 10 eval '[ "$(claim_field 6)" = boot-3 ]'
  dl_new="$(claim_field 7)"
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
  seed_origin
  printf 'v2 pending %s %s BOOTPEND boot-1 %s %s 1 0\n' "$BASE" "$id" $(( $(mono_harness) + 300 )) $(( $(date +%s) + 300 )) > "$T/state/claim"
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
  check "has-fetched armed at the claim 200 (N-6), before any token 200" eval '[ -f "$T/state/has-fetched" ] && [ "$(reqs token 200)" = 0 ]'
  ctl provisioning "{\"deviceId\":\"$(device_id)\",\"afterAttempts\":2,\"intervalMs\":0}" > /dev/null
  check "re-provisioned (C3) -> running with the new token" wait_for 40 eval 'cf_starts_at_least 1 && [ "$(cf_last_token)" = "tok-$(device_id)-reprov" ]'
  check "identity kept throughout; has-fetched now set" \
    eval '[ -f "$T/state/claimed" ] && [ -f "$T/state/has-fetched" ] && ! sed -n "/^waiting-tunnel|/,\$p" "$T/status.trace" | grep -q -e "^idle|" -e "^revoked|"'
}

# Strict JSON decoder (json_parse). Each case: body | expected, where the
# expectation is INVALID, ABSENT, or "<type>|<raw>|<decoded>" for "bound"
# (or the key given after a second |, see json_case).
json_case() {  # json_case <body> <key> <expected>
  local got
  got="$(source "$WRAPPER"; if json_parse "$1" "$2"; then
           if [ -n "${JT[$2]+x}" ]; then printf '%s|%s|%s' "${JT[$2]}" "${JR[$2]}" "${JD[$2]}"; else printf ABSENT; fi
         else printf INVALID; fi)"
  check "json_parse $(printf '%q' "$1" | cut -c1-60) [$2] = $3" test "$got" = "$3"
}

case_json_parse_unit() {
  json_case '{"error":"Tunnel not provisioned","bound":true}' bound 'true|true|true'
  json_case ' { "bound" : true } ' bound 'true|true|true'
  json_case '{"bound":false}' bound 'false|false|false'
  json_case '{"bound":"true"}' bound 'string|true|true'
  json_case '{"x":{"bound":true}}' bound ABSENT
  json_case '{"error":"\"bound\":true"}' bound ABSENT
  json_case '{"a":"x\\","bound":true}' bound 'true|true|true'
  json_case '{"error":"code_invalid"}' error 'string|code_invalid|code_invalid'
  json_case '{"error":"\u0063ode_invalid"}' error 'string|\u0063ode_invalid|code_invalid'
  json_case '{"name":"Living \"Room\" caf\u00e9 \ud83c\udfb5"}' name 'string|Living \"Room\" caf\u00e9 \ud83c\udfb5|Living "Room" caf?? ????'
  json_case '{"connEpoch":12,"n":-1.5e3,"z":null,"a":[1,{"b":[]}]}' connEpoch 'number|12|12'
  json_case '{"a":[1,{"b":[]}]}' a 'array|-|'
  local d65; d65="1$(printf '%064d' 0)"
  json_case "{\"n\":$d65,\"tunnelToken\":\"t\"}" n "number|$d65|$d65"
  json_case "{\"big\":-$d65.5e-300,\"tunnelToken\":\"t\"}" tunnelToken 'string|t|t'
  json_case "{\"n\":$d65" n INVALID
  json_case '{"n":1.5e+3x}' n INVALID
  json_case '{"n":1e5.5}' n INVALID
  json_case '{"n":--1}' n INVALID
  json_case '{}' bound ABSENT
  # Rejected: malformed / ambiguous bodies.
  json_case '{"error":"code_invalid",}' error INVALID
  json_case '{"error":"code_invalid","\u0065rror":"code_invalid"}' error INVALID
  json_case '{"error":"code_invalid","error":"code_invalid"}' error INVALID
  json_case '{"a":{"x":1,"x":2},"error":"code_invalid"}' error INVALID
  json_case '{"a":[},"bound":true}' bound INVALID
  json_case '{"bound":true}x' bound INVALID
  json_case '{"bound":true} {}' bound INVALID
  json_case '{"bound":true' bound INVALID
  json_case '[{"bound":true}]' bound INVALID
  json_case '"bound"' bound INVALID
  json_case '' bound INVALID
  json_case "$(printf '\001{"bound":true}')" bound INVALID
  json_case "$(printf '{"bound":true}\001')" bound INVALID
  json_case "$(printf '{"name":"a\tb"}')" name INVALID
  json_case '{"name":"bad\x01"}' name INVALID
  json_case '{"name":"\ud83c"}' name INVALID
  json_case '{"name":"\udfb5"}' name INVALID
  json_case "$(printf '{"name":"\xc3\x28"}')" name INVALID
  json_case "$(printf '{"name":"\xe0\x80\xaf"}')" name INVALID
  json_case '{"n":01}' n INVALID
  json_case '{"n":1.}' n INVALID
  json_case '{"n":+1}' n INVALID
  json_case '{"t":tru}' t INVALID
  json_case '{"a" "b"}' a INVALID
  json_case "{'a':1}" a INVALID
  local deep; deep="$(printf '{"a":%.0s' {1..40})1$(printf '}%.0s' {1..40})"
  json_case "$deep" a INVALID
}

case_json_parse_matches_node() {
  # Validity must agree with node's JSON.parse on every case where node
  # sees no duplicate key (node silently keeps the last duplicate).
  local bodies=(
    '{"a":1}' '{"a":[1,2,{"b":null}],"c":"\u00e9"}' '{"a":1,}' '{"a":[1,]}' '{"a":01}'
    '{"a":"\u12"}' '{"a":"x"} ' ' {"a":true}' '{"a":tRue}' '{"a":-0}' '{"a":-}' '{"a":1e5}'
    '{"a":1E+5}' '{"a":.5}' '{"a":"\/"}' '{"a":"\q"}' '{"":1}' '{"a":[[[]]]}' '{"a":{}}'
    '{"a":[}' '{"a":]}' '{,}' '{"a":1 "b":2}' '{"a":"\ud83c\udfb5"}' '{"a":[1 2]}'
    "{\"a\":1$(printf '%080d' 0)}" "{\"a\":-0.$(printf '%070d' 0)1e+0099}" '{"a":1e5.5}' '{"a":1-2}'
  )
  local b ours theirs
  for b in "${bodies[@]}"; do
    ours="$(source "$WRAPPER"; json_parse "$b" a && echo valid || echo invalid)"
    theirs="$(node -e 'try{const v=JSON.parse(process.argv[1]);console.log(v&&typeof v==="object"&&!Array.isArray(v)?"valid":"invalid")}catch{console.log("invalid")}' "$b")"
    check "$(printf '%q' "$b") agrees with JSON.parse ($theirs)" test "$ours" = "$theirs"
  done
}

# -- Round 4: claim durability, ambiguity, strict JSON, origin, C1-C4 --------
legacy_400='{"status":400,"body":{"error":"Invalid or expired pairing code"}}'
n503() { printf '{"status":503,"body":{}},%.0s' $(seq 1 "$1") | sed 's/,$//'; }

case_r4_inflight_persisted_before_dispatch() {
  WRAPPER_EXTRA="$CLAIM_DISPATCH_TRACE"
  ctl code '{"code":"FLY12345","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"claim","responses":[{"status":429,"body":{}}]}' > /dev/null
  start_wrapper
  drop_code FLY12345
  check "paired after the 429" wait_for 30 eval 'cf_starts_at_least 1 && state_is running'
  check "every dispatch saw the durable device-id and an inflight=1 record" \
    eval 'awk -F" [|] " '"'"'{ split($2, f, " "); if (f[4] != $1 || f[10] != 1) bad=1 } END { exit bad }'"'"' "$T/dispatch.log" && [ "$(wc -l < "$T/dispatch.log")" = 2 ]'
  check "the 429 left the claim unambiguous (ambig 0 at the second dispatch)" \
    test "$(sed -n 2p "$T/dispatch.log" | awk -F' [|] ' '{split($2,f," "); print f[9]}')" = 0
  check "device-id and claim record were fsynced" eval 'grep -q "device-id.tmp" "$T/sync.log" && grep -q "/claim.tmp" "$T/sync.log"'
}

case_r4_429_only_then_restart() {
  # 429 = known not committed; challenge failures = nothing sent. After a
  # restart the claim is still unambiguous, so an ordinary 400 ends it.
  ctl code '{"code":"RATE1234","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"claim","responses":[{"status":429,"body":{}},'"$legacy_400"']}' > /dev/null
  ctl script '{"endpoint":"challenge","responses":[{"real":true},'"$(n503 12)"']}' > /dev/null
  start_wrapper
  drop_code RATE1234
  check "one claim (429), then challenge failures" wait_for 30 eval '[ "$(reqs claim)" = 1 ] && [ "$(reqs challenge 503)" -ge 2 ]'
  stop_wrapper
  check "record on disk: pending, ambiguous 0, inflight 0" eval '[ "$(claim_field 2)" = pending ] && [ "$(claim_field 9)" = 0 ] && [ "$(claim_field 10)" = 0 ]'
  start_wrapper
  check "after restart the ordinary 400 is terminal" wait_for 60 eval 'state_is error && [ "$(reqs claim)" = 2 ]'
  check "record removed" test ! -e "$T/state/claim"
}

case_r4_stop_mid_claim_is_ambiguous() {
  # Stop while a claim is out: on reload inflight=1 becomes ambiguous,
  # so the next ordinary 400 is NOT terminal.
  WRAPPER_EXTRA="HTTP_MAX_TIME=20"
  ctl code '{"code":"MIDC1234","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"claim","responses":[{"hangMs":15000},'"$legacy_400"']}' > /dev/null
  start_wrapper
  drop_code MIDC1234
  check "claim in flight (record inflight=1)" wait_for 20 eval '[ "$(claim_field 10)" = 1 ]'
  stop_wrapper
  start_wrapper
  check "reloaded as ambiguous" wait_for 10 eval '[ "$(claim_field 9)" = 1 ] && [ "$(claim_field 10)" = 0 ]'
  check "the ordinary 400 after an unknown outcome is retried, then pairs" wait_for 60 eval 'cf_starts_at_least 1 && state_is running'
}

case_r4_ambiguity_through_expiry_and_reentry() {
  # Ambiguous claim -> expires -> STOP -> restart -> same code again:
  # the same id, still ambiguous, so the uniform 400 keeps it retrying.
  WRAPPER_EXTRA="PAIR_CODE_TTL=40"
  ctl code '{"code":"AMBX1234","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"claim","responses":['"$(n503 12)"']}' > /dev/null
  start_wrapper
  drop_code AMBX1234
  check "expired, ambiguous" wait_for 40 eval '[ "$(claim_field 2)" = expired ] && [ "$(claim_field 9)" = 1 ]'
  local id; id="$(claim_field 4)"
  stop_wrapper
  start_wrapper
  check "restart shows the pairable error, record kept" wait_for 10 eval 'state_is error && [ "$(claim_field 2)" = expired ]'
  ctl script '{"endpoint":"claim","replace":true,"responses":['"$legacy_400"']}' > /dev/null
  drop_code AMBX1234
  check "same code -> same id, ambiguity carried" wait_for 20 eval '[ "$(claim_field 2)" = pending ] && [ "$(claim_field 4)" = "$id" ] && [ "$(claim_field 9)" = 1 ]'
  check "uniform 400 retried, then the real claim pairs" wait_for 40 eval 'cf_starts_at_least 1 && state_is running'
  check "one register" test "$(reqs register)" = 1
}

case_r4_unambiguous_expiry_then_reentry() {
  WRAPPER_EXTRA="PAIR_CODE_TTL=40"
  ctl code '{"code":"UNAM1234","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"claim","responses":['"$(printf '{"status":429,"body":{}},%.0s' {1..11})"'{"status":429,"body":{}}]}' > /dev/null
  start_wrapper
  drop_code UNAM1234
  check "expired, not ambiguous" wait_for 40 eval '[ "$(claim_field 2)" = expired ] && [ "$(claim_field 9)" = 0 ]'
  stop_wrapper
  start_wrapper
  ctl script '{"endpoint":"claim","replace":true,"responses":['"$legacy_400"']}' > /dev/null
  local n; n="$(reqs claim)"
  drop_code UNAM1234
  check "same code, then an ordinary 400 is terminal at once" wait_for 30 eval 'state_is error && [ "$(status_get detail)" = "claim failed HTTP 400" ] && [ "$(reqs claim)" = $(( n + 1 )) ]'
}

case_r4_403_409_code_invalid_not_terminal_after_ambiguity() {
  ctl code '{"code":"CODE4039","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"claim","responses":[{"status":503,"body":{}},{"status":403,"body":{"error":"code_invalid"}},{"status":409,"body":{"error":"code_invalid"}}]}' > /dev/null
  start_wrapper
  drop_code CODE4039
  check "403/409 code_invalid retried; the real claim pairs" wait_for 40 eval 'cf_starts_at_least 1 && state_is running'
  check "one register, four claims" test "$(reqs register)$(reqs claim)" = 14
}

case_r4_auth_failed_retryable_before_ambiguity() {
  ctl code '{"code":"AUTH1234","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"claim","responses":[{"status":400,"body":{"error":"auth_failed"}}]}' > /dev/null
  start_wrapper
  drop_code AUTH1234
  check "first-attempt auth_failed is retried (C2) and pairs" wait_for 30 eval 'cf_starts_at_least 1 && state_is running'
  check "one register, two claims" test "$(reqs register)$(reqs claim)" = 12
}

case_r4_strict_json_terminal_only_when_valid() {
  ctl code '{"code":"JSON1234","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"claim","responses":[{"status":503,"body":{}},{"status":400,"body":"{\"error\":\"code_invalid\",}"},{"status":400,"body":"{\"error\":\"code_invalid\",\"\\u0065rror\":\"code_invalid\"}"}]}' > /dev/null
  start_wrapper
  drop_code JSON1234
  check "trailing comma / escaped duplicate key are not code_invalid; pairs" wait_for 40 eval 'cf_starts_at_least 1 && state_is running'
  check "one register" test "$(reqs register)" = 1
}

case_r4_malformed_token_200() {
  ctl code '{"code":"BADT1234","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"token","responses":[{"status":200,"body":"{\"tunnelToken\":\"tok-x\",\"name\":\"Den\",}"}]}' > /dev/null
  start_wrapper
  drop_code BADT1234
  check "a token 200 that is not strict JSON is malformed: exit 1, no tunnel" wait_for 30 wrapper_exited
  check "exit 1" test "$(exit_code)" = 1
  check "no cloudflared started" test "$(cf_starts)" = 0
}

case_r4_clock_behind_then_sync_then_reboot() {
  WRAPPER_EXTRA="PAIR_CODE_TTL=300"
  ctl code '{"code":"CLCK1234","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"claim","responses":['"$(n503 40)"']}' > /dev/null
  start_wrapper
  drop_code CLCK1234
  check "pending" wait_for 30 eval 'virt_at_least 30 && [ "$(claim_field 2)" = pending ]'
  stop_wrapper
  local wdl; wdl="$(claim_field 8)"
  echo boot-2 > "$T/boot_id"; echo -3600 > "$T/woff"
  start_wrapper
  check "reboot with the clock an hour behind: rebased, clamped" wait_for 10 eval '[ "$(claim_field 6)" = boot-2 ]'
  check "the ORIGINAL wall deadline is kept" test "$(claim_field 8)" = "$wdl"
  stop_wrapper
  echo boot-3 > "$T/boot_id"; echo 0 > "$T/woff"
  start_wrapper
  check "clock synced, reboot again: rebased from the original wall deadline" wait_for 10 eval '[ "$(claim_field 6)" = boot-3 ]'
  local expect; expect=$(( $(mono_harness) + wdl - ( $(date +%s) + $(virt) ) ))
  check "deadline from the original wall time (dl=$(claim_field 7) expect~$expect)" in_range "$(claim_field 7)" $(( expect - 4 )) $(( expect + 4 ))
  check "still confirming, not expired" eval 'state_is claiming && [ "$(claim_field 2)" = pending ]'
}

case_r4_bounded_decimals() {
  local pub id
  pub="$(openssl pkey -in "$T/state/device.key" -pubout -outform DER | tail -c 32 | basenc --base64url | tr -d '=')"
  id="$(curl -s -X POST "$BASE/api/devices/register" -H 'Content-Type: application/json' -d "{\"publicKey\":\"$pub\"}" | sed -n 's/.*"deviceId":"\([^"]*\)".*/\1/p')"
  local rec
  seed_origin
  for rec in "v2 pending $BASE $id CODE1 boot-1 0123 456 0 0" \
             "v2 pending $BASE $id CODE1 boot-1 1234567890123 456 0 0" \
             "v2 pending $BASE $id CODE1 boot-1 12 -5 0 0" \
             "v2 pending $BASE $id CODE1 boot-1 12 34 2 0" \
             "v2 pending $BASE $id CODE1 boot-1 12 34 0 0 extra"; do
    printf '%s\n' "$rec" > "$T/state/claim"
    : > "$T/wrapper.log"
    start_wrapper
    check "rejected: $(printf '%s' "$rec" | cut -d' ' -f7-)" wait_for 10 eval 'log_has "Unreadable claim record" && state_is idle && [ ! -e "$T/state/claim" ]'
    stop_wrapper
  done
}

case_r4_device_id_write_fails() {
  # A directory at the device-id path: the identity cannot be published,
  # so NO claim is sent and the code is kept; once fixed, it pairs.
  WRAPPER_EXTRA="$D1_TRACE"
  seed_origin
  mkdir -p "$T/state/device-id"
  ctl code '{"code":"FULL1234","name":"Den"}' > /dev/null
  start_wrapper
  drop_code FULL1234
  check "storage error reported, nothing sent" wait_for 20 eval 'traced "claiming|local storage error -- retrying" && [ "$(reqs claim)" = 0 ]'
  rmdir "$T/state/device-id"
  check "code kept: pairs once storage works" wait_for 40 eval 'cf_starts_at_least 1 && state_is running'
}

case_r4_failed_fsync_at_pending_begin() {
  WRAPPER_EXTRA="$D1_TRACE"
  echo 3 > "$T/fault.sync"; echo "/claim" > "$T/fault.sync.match"
  ctl code '{"code":"SYNC1234","name":"Den"}' > /dev/null
  start_wrapper
  drop_code SYNC1234
  check "fsync failures on the claim record: nothing sent" wait_for 20 eval 'grep -q "sync FAILED" "$T/sync.log" && traced "claiming|local storage error -- retrying" && [ "$(reqs claim)" = 0 ]'
  check "pairs once fsync works again" wait_for 60 eval 'cf_starts_at_least 1 && state_is running'
}

case_r4_failed_fsync_has_fetched() {
  # At the claim 200 (N-6): the pairing is finished locally, no token
  # request until has-fetched is durable.
  WRAPPER_EXTRA="$FETCH_TRACE"
  echo 2 > "$T/fault.sync"; echo "has-fetched" > "$T/fault.sync.match"
  ctl code '{"code":"HFET1234","name":"Den"}' > /dev/null
  start_wrapper
  drop_code HFET1234
  check "claim 200 with has-fetched not durable: finalised locally, then pairs" wait_for 40 eval 'cf_starts_at_least 1 && state_is running && log_has "Pairing confirmed but not yet stored"'
  check "one claim; first token request only after has-fetched is durable" \
    eval '[ "$(reqs claim)" = 1 ] && [ "$(grep "^/api/devices/token " "$T/api.trace" | head -n1 | cut -d" " -f2)" = fetched ]'
  # At load (a claimed marker without has-fetched, e.g. pre-T72).
  stop_wrapper
  rm -f "$T/state/has-fetched"
  local n; n="$(cf_starts)"
  echo 1 > "$T/fault.sync"
  start_wrapper
  check "load with has-fetched not durable: exit 1, no tunnel" wait_for 30 wrapper_exited
  check "exit 1" test "$(exit_code)" = 1
  check "no cloudflared started" test "$(cf_starts)" = "$n"
}

# -- Round 6: N-6 (T60 lock amended: claim success arms has-fetched) ---------
case_r6_n6_claim_200_token_401_confirm_idle() {
  # Deleted after the claim 200 but before any token 200: the two-401
  # confirmation returns the device to idle (round 5 looped on "401
  # pre-first-fetch" forever).
  WRAPPER_EXTRA="$D1_TRACE; $FETCH_TRACE"
  ctl code '{"code":"NSIX1234","name":"Den"}' > /dev/null
  script_token '[{"status":401,"body":{"error":"Unauthorized"}},{"status":401,"body":{"error":"Unauthorized"}}]'
  start_wrapper
  drop_code NSIX1234
  check "claim 200, then token 401, confirmed 401 -> idle" wait_for 40 eval 'state_is idle && traced "idle|access revoked -- enter a new pairing code"'
  check "went through the revoke confirmation" eval 'traced "revoked|verifying with server" && log_has "Revoke CONFIRMED"'
  check "has-fetched was durable before the first token request" test "$(grep "^/api/devices/token " "$T/api.trace" | head -n1 | cut -d" " -f2)" = fetched
  check "two token 401s, no tunnel ever started" eval '[ "$(reqs token 401)" = 2 ] && [ "$(cf_starts)" = 0 ]'
  local d=$(( $(poll_line 2 | cut -d' ' -f1) - $(poll_line 1 | cut -d' ' -f1) ))
  check "confirmation ~60s after the first 401 (got $d)" in_range "$d" 60 71
  check "identity cleared" identity_cleared
  check "never the pre-first-fetch loop" eval '! log_has "401 before first fetch"'
}

case_r6_n6_bound_503_revoke_confirm_idle() {
  # A claimed marker without has-fetched (claim 200 recovered by the
  # token path, or a pre-round-6 install): has-fetched is armed at load
  # (round 7; round 6 armed it on the bound 503); while bound 503s
  # continue, a revoke is confirmed and returns to idle.
  WRAPPER_EXTRA="$D1_TRACE; $FETCH_TRACE"
  local id
  id="$(stub_session 'register')"
  ctl code '{"code":"BNDR1234","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"claim","responses":[{"real":true,"provision":false}]}' > /dev/null
  stub_session "claim $id BNDR1234" > /dev/null
  echo "$id" > "$T/state/device-id"; echo "$id" > "$T/state/claimed"; seed_origin
  start_wrapper
  check "bound 503s with has-fetched armed" wait_for 30 eval '[ "$(reqs token 503)" -ge 1 ] && [ -f "$T/state/has-fetched" ]'
  check "armed at load, before the first token request" test "$(grep "^/api/devices/token " "$T/api.trace" | head -n1 | cut -d" " -f2)" = fetched
  ctl revoke "{\"deviceId\":\"$id\"}" > /dev/null
  check "revoke -> confirm -> idle" wait_for 40 eval 'state_is idle && traced "revoked|verifying with server" && log_has "Revoke CONFIRMED"'
  check "identity cleared, no tunnel" eval 'identity_cleared && [ "$(cf_starts)" = 0 ]'
}

case_r6_n6_401_before_claim_success_never_clears() {
  # No claim success known: a pending claim never probes token, so no
  # 401 can arrive; nothing is armed.
  WRAPPER_EXTRA="$D1_TRACE"
  ctl code '{"code":"PEND1234","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"claim","responses":['"$(n503 4)"']}' > /dev/null
  start_wrapper
  drop_code PEND1234
  check "pending claim retried" wait_for 30 eval '[ "$(reqs claim 503)" -ge 3 ]'
  check "no token request (no 401 can arrive) before the claim succeeds" test "$(reqs token)" = 0
  check "nothing armed, nothing claimed" eval '[ ! -e "$T/state/has-fetched" ] && [ ! -e "$T/state/claimed" ]'
}

case_r4_retry_after_honoured() {
  WRAPPER_EXTRA="$POLL_TRACE"
  ctl code '{"code":"RTRA1234","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"token","responses":[{"status":503,"body":{"error":"Tunnel not provisioned","bound":true},"headers":{"Retry-After":"37"}},{"status":503,"body":{"error":"Tunnel not provisioned","bound":true},"headers":{"Retry-After":"99999"}},{"status":503,"body":{"error":"x"},"headers":{"Retry-After":"99999"}}]}' > /dev/null
  start_wrapper
  drop_code RTRA1234
  check "four token fetches" wait_for 60 polls_at_least 4
  check "bound 503 Retry-After 37 honoured (got $(poll_delta 2))" in_range "$(poll_delta 2)" 37 43
  check "Retry-After capped at 600 (got $(poll_delta 3))" in_range "$(poll_delta 3)" 600 606
  check "non-bound 503 ignores Retry-After (got $(poll_delta 4))" in_range "$(poll_delta 4)" 5 30
}

case_r4_provisioning_rate_limited() {
  ctl code '{"code":"PROV5678","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"claim","responses":[{"real":true,"provision":false}]}' > /dev/null
  start_wrapper
  drop_code PROV5678
  check "claimed, waiting" wait_for 30 test -f "$T/state/claimed"
  ctl provisioning "{\"deviceId\":\"$(device_id)\",\"afterAttempts\":2,\"intervalMs\":8000}" > /dev/null
  check "resolves" wait_for 60 eval 'cf_starts_at_least 1 && state_is running'
  check "exactly 2 provisioning attempts despite more fetches" eval '[ "$(grep -c "\"ep\":\"provision-attempt\"" "$T/stub/requests.jsonl")" = 2 ] && [ "$(reqs token 503)" -gt 2 ]'
}

case_r4_c4_fault_keeps_identity() {
  pair_running || { bad "setup pair"; return; }
  ctl fault '{"consume":2}' > /dev/null
  check "two rechecks hit the challenge-store fault (503)" wait_for 40 eval '[ "$(reqs token 503)" -ge 2 ]'
  check "identity kept, tunnel untouched, no revoke flow" \
    eval 'identity_intact && [ "$(cf_starts)" = 1 ] && cf_running && ! log_has "REVOKED"'
}

case_r4_api_base_flip_with_pending_claim() {
  # A second stub plays the new origin.
  mkdir -p "$T/stub2"; : > "$T/stub2/requests.jsonl"
  node "$HERE/stub-api.mjs" "$T/stub2" &
  local stub2=$! i
  for (( i=0; i<100; i++ )); do [ -s "$T/stub2/port" ] && break; command sleep 0.05; done
  ctl code '{"code":"FLIP1234","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"claim","responses":['"$(n503 20)"']}' > /dev/null
  start_wrapper
  drop_code FLIP1234
  check "pending against origin 1" wait_for 30 eval '[ "$(claim_field 2)" = pending ] && [ "$(claim_field 3)" = "$BASE" ]'
  stop_wrapper
  local base2="http://127.0.0.1:$(cat "$T/stub2/port")"
  echo "$base2" > "$T/conf/api-base"
  start_wrapper
  check "flip logged; starts unpaired" wait_for 10 eval 'log_has "API base changed" && state_is idle'
  check "claim record and device-id gone; origin updated" eval '[ ! -e "$T/state/claim" ] && [ ! -e "$T/state/device-id" ] && [ "$(cat "$T/state/api-origin")" = "$base2" ]'
  command sleep 1
  check "the old code was never sent to the new origin" eval '! grep -q "\"ep\":\"claim\"" "$T/stub2/requests.jsonl"'
  kill "$stub2" 2>/dev/null || true; wait "$stub2" 2>/dev/null || true
}

case_r4_api_base_flip_paired_device() {
  pair_running || { bad "setup pair"; return; }
  stop_wrapper
  echo "https://other-origin.invalid" > "$T/conf/api-base"
  start_wrapper
  check "paired identity from the old origin is not used" wait_for 10 eval 'log_has "API base changed" && state_is idle && identity_cleared'
}

# Direct contract checks against the stub (no wrapper loop): sign with
# the wrapper's own functions.
# SESSION_BASE: the API base (= v1 origin) the session uses (default the stub).
stub_session() {  # stub_session <script> ; runs in a sourced subshell, prints label=value lines
  (
    source "$WRAPPER"; eval "$WRAPPER_PATHS"; API_BASE="${SESSION_BASE:-$BASE}"; set +eu +o pipefail
    CHALLENGE=""; SIGNATURE=""
    # send_claim <deviceId> <code> [sig member]: POST the held CHALLENGE +
    # SIGNATURE; the third argument replaces ,"sig":"v1" ("" = no member).
    send_claim() {
      api_post /api/devices/claim "{\"code\":\"$2\",\"deviceId\":\"$1\",\"challenge\":\"$CHALLENGE\",\"signature\":\"$SIGNATURE\"${3-,\"sig\":\"v1\"}}"
      printf '%s %s' "$HTTP_CODE" "$HTTP_BODY"
    }
    send_token() {  # send_token <deviceId> [sig member] -> HTTP status
      api_post /api/devices/token "{\"deviceId\":\"$1\",\"challenge\":\"$CHALLENGE\",\"signature\":\"$SIGNATURE\"${2-,\"sig\":\"v1\"}}"
      printf '%s' "$HTTP_CODE"
    }
    # challenge_for <deviceId> [purpose]: fetch + sign WITHOUT the
    # wrapper's origin handshake (server-side contract checks);
    # wchallenge: the wrapper's own get_signed_challenge.
    challenge_for() {
      DEVICE_ID="$1"; CHALLENGE=""
      api_post /api/devices/challenge "{\"deviceId\":\"$1\"}"
      json_parse "$HTTP_BODY" challenge && CHALLENGE="$(json_str_raw challenge)"
      sign_transcript "${2:-claim}"
    }
    wchallenge() { DEVICE_ID="$1"; get_signed_challenge "${2:-claim}"; }
    claim() {  # claim <deviceId> <code> [keyfile]
      local kf="${3:-$KEY_FILE}" k0="$KEY_FILE"
      KEY_FILE="$kf"; challenge_for "$1" claim; KEY_FILE="$k0"
      send_claim "$1" "$2"
    }
    claim_v0() {  # claim_v0 <deviceId> <code>: v0 proof (bare challenge bytes, no sig member)
      challenge_for "$1" claim
      local d; d="$(mktemp -d)"
      b64url_decode "$CHALLENGE" > "$d/m"
      openssl pkeyutl -sign -inkey "$KEY_FILE" -rawin -in "$d/m" -out "$d/s"
      SIGNATURE="$(basenc --base64url < "$d/s" | tr -d '=\n')"; rm -rf "$d"
      send_claim "$1" "$2" ""
    }
    register() { api_post /api/devices/register "{\"publicKey\":\"$(public_key_b64url)\"}"; json_parse "$HTTP_BODY" deviceId; json_str_raw deviceId; }
    claim_late() {  # claim_late <deviceId> <code>: sign, wait past the challenge TTL, claim
      challenge_for "$1" claim; command sleep 0.1
      send_claim "$1" "$2"
    }
    eval "$1"
  )
}
bound_mac() { ctl state | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const b=JSON.parse(s).bound[process.argv[1]];console.log(b?b.codeMac:"none")})' "$1"; }
code_claimed() { ctl state | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const c=JSON.parse(s).codes[process.argv[1]];console.log(c?String(c.claimed):"gone")})' "$1"; }
commits_for() { grep "\"ep\":\"commit\"" "$T/stub/requests.jsonl" | grep -c "\"deviceId\":\"$1\"" || true; }

case_r4_contract_invariants() {
  local CI='{"error":"code_invalid"}' id1 id2 out
  id1="$(stub_session 'register')"
  # Terminal 4xx => never committed, never committable on retry.
  out="$(stub_session "claim $id1 NOPE0001; echo; claim $id1 NOPE0001")"
  check "unknown code: 400 code_invalid twice, byte-identical" test "$out" = "400 $CI"$'\n'"400 $CI"
  ctl code '{"code":"EXPI0001","name":"Den","ttlMs":1}' > /dev/null; command sleep 0.1
  out="$(stub_session "claim $id1 EXPI0001; echo; claim $id1 EXPI0001")"
  check "expired code: 400 code_invalid twice" test "$out" = "400 $CI"$'\n'"400 $CI"
  check "expired code never burned" test "$(code_claimed EXPI0001)" = false
  ctl code '{"code":"UNVE0001","name":"Den","unverified":true}' > /dev/null
  out="$(stub_session "claim $id1 UNVE0001; echo; claim $id1 UNVE0001")"
  check "unverified owner: byte-identical 400 code_invalid twice" test "$out" = "400 $CI"$'\n'"400 $CI"
  check "unverified owner: code not burned" test "$(code_claimed UNVE0001)" = false
  check "no commit for any of those" test "$(commits_for "$id1")" = 0
  # auth_failed: wrong key, expired challenge -- retryable, no commit.
  openssl genpkey -algorithm ed25519 -out "$T/other.key" 2>/dev/null
  ctl code '{"code":"GOOD0001","name":"Den"}' > /dev/null
  out="$(stub_session "claim $id1 GOOD0001 $T/other.key")"
  check "wrong key: 400 auth_failed, nothing committed" eval '[ "$out" = "400 {\"error\":\"auth_failed\"}" ] && [ "$(commits_for "$id1")" = 0 ]'
  ctl challenge-ttl '{"ms":1}' > /dev/null
  out="$(stub_session "claim_late $id1 GOOD0001")"
  ctl challenge-ttl '{"ms":120000}' > /dev/null
  check "expired challenge: 400 auth_failed" test "$out" = '400 {"error":"auth_failed"}'
  out="$(stub_session "claim $id1 GOOD0001")"
  check "after auth_failed the same (id, code) can still commit" eval '[ "${out%% *}" = 200 ] && [ "$(commits_for "$id1")" = 1 ]'
  # C1: replay, independent of the code row; bound device + other code.
  local mac; mac="$(bound_mac "$id1")"
  out="$(stub_session "claim $id1 NOPE0002")"
  check "bound device signing for an unknown code: 400 code_invalid" test "$out" = "400 $CI"
  check "binding unchanged" test "$(bound_mac "$id1")" = "$mac"
  ctl sweep-codes > /dev/null
  out="$(stub_session "claim $id1 GOOD0001")"
  check "replay after the code row was swept: 200" eval '[ "${out%% *}" = 200 ] && [ "$(code_claimed GOOD0001)" = gone ]'
  out="$(ctl code '{"code":"GOOD0001","name":"Other owner"}')"
  check "a swept code text is never reissued (tombstone, decision 9)" test "$out" = '{"error":"tombstoned"}'
  out="$(stub_session "claim $id1 GOOD0001")"
  check "replay after the refused reissue: still 200, one commit" eval '[ "${out%% *}" = 200 ] && [ "$(code_claimed GOOD0001)" = gone ] && [ "$(commits_for "$id1")" = 1 ]'
  id2="$(stub_session 'register')"
  out="$(stub_session "claim $id2 GOOD0001")"
  check "the swept, tombstoned code is code_invalid for another device" test "$out" = "400 $CI"
  ctl code '{"code":"CONS0001","name":"Den"}' > /dev/null
  out="$(stub_session "claim $id2 CONS0001")"
  check "a fresh code pairs the other device" test "${out%% *}" = 200
  local id3; id3="$(stub_session 'register')"
  out="$(stub_session "claim $id3 CONS0001")"
  check "code consumed by a different device: 400 code_invalid" test "$out" = "400 $CI"
  # C3: unprovisioned claim -> hostname null.
  ctl code '{"code":"NOTU0001","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"claim","responses":[{"real":true,"provision":false}]}' > /dev/null
  local id4; id4="$(stub_session 'register')"
  out="$(stub_session "claim $id4 NOTU0001")"
  check "unprovisioned claim: 200 with hostname null" eval '[[ "$out" == 200*"\"hostname\":null"* ]]'
  out="$(stub_session "DEVICE_ID=$id4; fetch_token; printf '%s %s|%s|%s' \"\$HTTP_CODE\" \"\$HTTP_BODY\" \"\$HTTP_RETRY_AFTER\" \"\$TOKEN_BOUND\"")"
  check "token: 503 bound:true with Retry-After" eval '[[ "$out" == "503 {\"error\":\"Tunnel not provisioned\",\"bound\":true}|"[0-9]*"|1" ]]'
  # C4: challenge-store fault after signature verification.
  ctl fault '{"consume":1}' > /dev/null
  out="$(stub_session "DEVICE_ID=$id1; fetch_token; printf '%s %s|%s|%s|%s' \"\$HTTP_CODE\" \"\$HTTP_BODY\" \"\$HTTP_RETRY_AFTER\" \"\$TOKEN_RESULT\" \"\$TOKEN_BOUND\"")"
  check "C4: exact middleware 503, Retry-After 5, no bound, a retry (never 401)" \
    test "$out" = '503 {"error":"Service temporarily unavailable"}|5|retry|'
}

# -- Round 5: claim 200 shape, HTTP boundary, finalisation, origin, stub ----
html_200='{"status":200,"body":"<html><body>Pages</body></html>"}'

case_r5_claim_200_html_expires_pairable() {
  WRAPPER_EXTRA="PAIR_CODE_TTL=40"
  ctl code '{"code":"HTML1234","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"claim","responses":['"$(printf '%s,' $(for i in $(seq 1 12); do echo "$html_200"; done) | sed 's/,$//')"']}' > /dev/null
  start_wrapper
  drop_code HTML1234
  check "HTML 200s are retried until the deadline, then pairable error" wait_for 40 eval 'state_is error && [ "$(claim_field 2)" = expired ]'
  check "never marked claimed; outcome kept unknown" eval '[ ! -e "$T/state/claimed" ] && [ "$(claim_field 9)" = 1 ]'
  check "logged as an unexpected 200 body" log_has "claim (unexpected 200 body) HTTP 200"
}

case_r5_claim_200_wrong_shape_retried() {
  ctl code '{"code":"SHAP1234","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"claim","responses":[{"status":200,"body":{"deviceId":"00000000-0000-4000-8000-000000000000","name":"x","hostname":null}},{"real":true,"name":5}]}' > /dev/null
  start_wrapper
  drop_code SHAP1234
  check "wrong-id 200 and committed-but-malformed 200 retried; the replay pairs" wait_for 40 eval 'cf_starts_at_least 1 && state_is running'
  check "one register, three claims (last = C1 replay)" test "$(reqs register)$(reqs claim)" = 13
  check "claimed marker holds the device id" test "$(cat "$T/state/claimed")" = "$(device_id)"
}

case_r5_nul_body_not_terminal() {
  ctl code '{"code":"NULB1234","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"claim","responses":[{"status":503,"body":{}},{"status":400,"body":"{\"\\u0065rror\":\"code_invalid\"}\u0000"},{"status":400,"body":"{\"error\":\"code_invalid\"}\u0001"}]}' > /dev/null
  start_wrapper
  drop_code NULB1234
  check "400 code_invalid bodies with a raw NUL / 0x01 are not terminal; pairs" wait_for 40 eval 'cf_starts_at_least 1 && state_is running'
  check "both seen as control-byte responses" eval '[ "$(grep -c "control-bytes response" "$T/wrapper.log")" = 2 ]'
}

case_r5_nul_body_before_ambiguity() {
  ctl code '{"code":"NULF1234","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"claim","responses":[{"status":400,"body":"{\"error\":\"code_invalid\"}\u0000"}]}' > /dev/null
  start_wrapper
  drop_code NULF1234
  check "first-attempt NUL-bearing 400 is inconclusive, not terminal; pairs" wait_for 40 eval 'cf_starts_at_least 1 && state_is running'
}

case_r5_oversized_body_inconclusive() {
  local pad; pad="$(head -c 70000 /dev/zero | tr '\0' x)"
  ctl code '{"code":"HUGE1234","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"claim","responses":[{"status":400,"body":"{\"error\":\"code_invalid\",\"pad\":\"'"$pad"'\"}"},{"status":400,"chunked":true,"body":"{\"error\":\"code_invalid\",\"pad\":\"'"$pad"'\"}"}]}' > /dev/null
  start_wrapper
  drop_code HUGE1234
  check "oversized 400s (declared length and length-less) are inconclusive; pairs" wait_for 40 eval 'cf_starts_at_least 1 && state_is running'
  check "both seen as oversized" eval '[ "$(grep -c "oversized response" "$T/wrapper.log")" = 2 ]'
  check "no response temp dir left behind" eval '! ls -A "$T/run" | grep -q "^\.http\."'
}

case_r5_retry_after_supervise() {
  WRAPPER_EXTRA="$POLL_TRACE"
  pair_running || { bad "setup pair"; return; }
  script_token '[{"status":503,"body":{"error":"Tunnel not provisioned","bound":true},"headers":{"Retry-After":"300"}},{"status":503,"body":{"error":"Tunnel not provisioned","bound":true},"headers":{"Retry-After":"10"}}]'
  check "four fetches" wait_for 60 polls_at_least 4
  check "recheck: bound 503 Retry-After 300 honoured (got $(poll_delta 3))" in_range "$(poll_delta 3)" 300 306
  check "recheck: Retry-After below RECHECK_RETRY waits RECHECK_RETRY (got $(poll_delta 4))" in_range "$(poll_delta 4)" 60 66
  check "tunnel stayed up" eval '[ "$(cf_starts)" = 1 ] && cf_running && identity_intact'
}

case_r5_retry_after_revoke_confirmation() {
  WRAPPER_EXTRA="$POLL_TRACE"
  pair_running || { bad "setup pair"; return; }
  script_token '[{"status":401,"body":{}},{"status":503,"body":{"error":"Tunnel not provisioned","bound":true},"headers":{"Retry-After":"200"}}]'
  check "resumed after confirmation" wait_for 60 eval 'polls_at_least 4 && cf_starts_at_least 2'
  check "confirmation after the revoke delay (got $(poll_delta 3))" in_range "$(poll_delta 3)" 60 66
  check "bound 503 at confirmation: Retry-After 200 honoured (got $(poll_delta 4))" in_range "$(poll_delta 4)" 200 206
  check "identity kept" identity_intact
}

case_r5_finalise_until_durable() {
  # The claimed marker is renamed into place but its directory fsync
  # fails twice: the claim stays in "final" (no network) until durable.
  WRAPPER_EXTRA='eval "origw_$(declare -f write_file_durable)"; write_file_durable() { local n=0; if [ "$1" = "$CLAIMED_FLAG" ] && [ -s "$T/fault.claimed" ]; then n="$(cat "$T/fault.claimed")"; fi; if [ "$n" -gt 0 ]; then echo $(( n - 1 )) > "$T/fault.claimed"; origw_write_file_durable "$@"; return 1; fi; origw_write_file_durable "$@"; }'"; $D1_TRACE"
  echo 2 > "$T/fault.claimed"
  ctl code '{"code":"FINL1234","name":"Den"}' > /dev/null
  start_wrapper
  drop_code FINL1234
  check "pairs once the marker is durable" wait_for 40 eval 'cf_starts_at_least 1 && state_is running'
  check "finalising was reported, no new code accepted meanwhile" eval 'traced "claiming|local storage error -- finishing pairing" && log_has "no new code accepted"'
  check "one claim only (finalising is local)" test "$(reqs claim)" = 1
  check "marker holds the id; record retired" eval '[ "$(cat "$T/state/claimed")" = "$(device_id)" ] && [ ! -e "$T/state/claim" ]'
}

case_r5_stale_marker_recovers_record() {
  # A marker left visible for another id while a newer claim is pending.
  local pub id
  pub="$(openssl pkey -in "$T/state/device.key" -pubout -outform DER | tail -c 32 | basenc --base64url | tr -d '=')"
  id="$(curl -s -X POST "$BASE/api/devices/register" -H 'Content-Type: application/json' -d "{\"publicKey\":\"$pub\"}" | sed -n 's/.*"deviceId":"\([^"]*\)".*/\1/p')"
  ctl code '{"code":"STAL5678","name":"Den"}' > /dev/null
  seed_origin
  echo "$id" > "$T/state/device-id"
  echo "00000000-0000-4000-8000-0000000000aa" > "$T/state/claimed"; touch "$T/state/has-fetched"
  printf 'v2 pending %s %s STAL5678 boot-1 %s %s 0 0\n' "$BASE" "$id" $(( $(mono_harness) + 300 )) $(( $(date +%s) + 300 )) > "$T/state/claim"
  start_wrapper
  check "stale marker dropped, pending claim resumed and paired" wait_for 40 eval 'cf_starts_at_least 1 && state_is running && log_has "claimed marker does not belong"'
  check "paired with the record's id" eval '[ "$(device_id)" = "$id" ] && [ "$(cat "$T/state/claimed")" = "$id" ]'
}

case_r5_marker_matching_record_finishes() {
  pair_running || { bad "setup pair"; return; }
  stop_wrapper
  local id n; id="$(device_id)"; n="$(reqs claim)"
  printf 'v2 pending %s %s PAIR1234 boot-1 %s %s 1 1\n' "$BASE" "$id" $(( $(mono_harness) + 300 )) $(( $(date +%s) + 300 )) > "$T/state/claim"
  start_wrapper
  check "interrupted finalisation completed, no claim sent" wait_for 30 eval 'state_is running && log_has "was confirmed -- finishing it" && [ "$(reqs claim)" = "$n" ]'
  check "record retired" test ! -e "$T/state/claim"
}

case_r5_final_record_no_network() {
  pair_running || { bad "setup pair"; return; }
  stop_wrapper
  local id n; id="$(device_id)"; n="$(reqs claim)"
  rm -f "$T/state/claimed" "$T/state/has-fetched" "$T/run/status.json"
  printf 'v2 final %s %s PAIR1234 boot-1 %s %s 0 0\n' "$BASE" "$id" $(( $(mono_harness) + 300 )) $(( $(date +%s) + 300 )) > "$T/state/claim"
  start_wrapper
  check "final record finished locally, then running" wait_for 30 eval 'state_is running && log_has "was confirmed -- finishing it"'
  check "no claim sent" test "$(reqs claim)" = "$n"
  check "marker holds the id; record retired" eval '[ "$(cat "$T/state/claimed")" = "$id" ] && [ ! -e "$T/state/claim" ]'
}

case_r5_legacy_marker_bound() {
  pair_running || { bad "setup pair"; return; }
  stop_wrapper
  : > "$T/state/claimed"
  start_wrapper
  check "pre-T72 empty marker rebound to the device id" wait_for 30 eval 'state_is running && log_has "Pre-T72 claimed marker" && [ "$(cat "$T/state/claimed")" = "$(device_id)" ]'
}

case_r5_marker_for_other_id_resets() {
  pair_running || { bad "setup pair"; return; }
  stop_wrapper
  echo "00000000-0000-4000-8000-0000000000bb" > "$T/state/claimed"
  start_wrapper
  check "marker for another id, no record: unclaimed" wait_for 20 eval 'state_is idle && identity_cleared && log_has "belongs to another device id"'
}

case_r5_origin_flip_discards_queued_code() {
  mkdir -p "$T/stub2"; : > "$T/stub2/requests.jsonl"
  node "$HERE/stub-api.mjs" "$T/stub2" &
  local stub2=$! i
  for (( i=0; i<100; i++ )); do [ -s "$T/stub2/port" ] && break; command sleep 0.05; done
  seed_origin
  drop_code QUEU1234          # accepted by /api/pair just before the restart
  echo "http://127.0.0.1:$(cat "$T/stub2/port")" > "$T/conf/api-base"
  start_wrapper
  check "flip discards the queued code and starts idle" wait_for 10 eval 'state_is idle && log_has "Discarded a queued pairing code" && no_drop'
  command sleep 1
  check "nothing was sent to the new origin" test "$(wc -l < "$T/stub2/requests.jsonl")" = 0
  kill "$stub2" 2>/dev/null || true; wait "$stub2" 2>/dev/null || true
}

case_r5_upgrade_legacy_matches() {
  pair_running || { bad "setup pair"; return; }
  stop_wrapper
  rm -f "$T/state/api-origin"; echo "$BASE" > "$T/state/api-base"
  start_wrapper
  check "legacy record names the current base: identity kept" wait_for 30 eval 'state_is running && identity_intact && log_has "legacy record names"'
  check "legacy file consumed; origin recorded" eval '[ ! -e "$T/state/api-base" ] && [ "$(cat "$T/state/api-origin")" = "$BASE" ]'
}

case_r5_upgrade_legacy_differs_or_missing() {
  local legacy
  for legacy in "https://other-origin.invalid" ""; do
    echo "00000000-0000-4000-8000-0000000000cc" > "$T/state/device-id"
    echo "00000000-0000-4000-8000-0000000000cc" > "$T/state/claimed"; touch "$T/state/has-fetched"
    rm -f "$T/state/api-origin" "$T/state/api-base"
    [ -n "$legacy" ] && echo "$legacy" > "$T/state/api-base"
    : > "$T/wrapper.log"
    start_wrapper
    check "no origin, legacy '${legacy:-absent}': starts unpaired and says so" wait_for 20 eval 'state_is idle && identity_cleared && log_has "no matching legacy record"'
    check "no network" test "$(total_reqs)" = 0
    stop_wrapper
  done
}

case_r5_take_code_normalisation() {
  local got
  local tk='source "$WRAPPER"; eval "$WRAPPER_PATHS"; API_BASE="$BASE"'
  got="$(eval "$tk"; ln -s "origin $BASE"$'\n ab-cd 12' "$PAIR_DIR/code"; take_code; printf '[%s|%s]' "$CODE_IN" "$CODE_DROP")"
  check "drop ' ab-cd 12' -> ABCD12" test "$got" = "[ABCD12|]"
  got="$(eval "$tk"; ln -s "origin $BASE"$'\n'"$(printf %033d 0)" "$PAIR_DIR/code"; take_code; printf '[%s|%s]' "$CODE_IN" "$CODE_DROP")"
  check "33 alphanumerics -> invalid" test "$got" = "[|invalid]"
  got="$(eval "$tk"; ln -s "origin $BASE"$'\nABCD12'"$(printf -- '-%.0s' {1..500})" "$PAIR_DIR/code"; take_code; printf '[%s|%s]' "$CODE_IN" "$CODE_DROP")"
  check "drop over 512 bytes -> invalid (no truncation)" test "$got" = "[|invalid]"
  # volumio owns the drop dir: a link to another file must not leak that file
  printf 'origin %s\nSECRET12\n' "$BASE" > "$T/victim"
  got="$(eval "$tk"; ln -s "$T/victim" "$PAIR_DIR/code"; take_code; printf '[%s|%s]' "$CODE_IN" "$CODE_DROP")"
  check "a link to a file is never followed (its text has no origin tag)" test "$got" = "[|untagged]"
  check "each drop consumed" no_drop
  check "same result as index.js / the stub for the same input" \
    test "$(node -e 'const n=s=>{const v=String(s).replace(/[^A-Za-z0-9]/g,"").toUpperCase();return v.length>=1&&v.length<=32?v:""};process.stdout.write(n(" ab-cd 12\n"))')" = ABCD12
}

case_r5_stub_delayed_claim_bound_to_issuance() {
  local CI='{"error":"code_invalid"}' id out
  id="$(stub_session 'register')"
  # Held request for issuance 1; the code expires; a retry gets terminal
  # code_invalid; reissuing the text is refused (tombstone); the held
  # request must not bind.
  local t0=$SECONDS
  ctl code '{"code":"DLAY01","name":"Den","ttlMs":6000}' > /dev/null
  ctl script '{"endpoint":"claim","responses":[{"real":true,"commitDelayMs":12000}]}' > /dev/null
  stub_session "claim $id DLAY01" > "$T/held.out" &
  local held=$!
  check "request held for issuance 1" wait_for 20 eval 'grep -q "\"ep\":\"claim-held\"" "$T/stub/requests.jsonl"'
  while [ $(( SECONDS - t0 )) -lt 7 ]; do command sleep 0.2; done   # issuance 1 expired
  out="$(stub_session "claim $id DLAY01")"
  check "retry after expiry: terminal 400 code_invalid" test "$out" = "400 $CI"
  out="$(ctl code '{"code":"DLAY01","name":"Other owner"}')"
  check "reissuing the expired text is refused (tombstone)" test "$out" = '{"error":"tombstoned"}'
  wait "$held"
  check "the held request does NOT bind (issuance 1 expired)" test "$(cat "$T/held.out")" = "400 $CI"
  check "no binding, expired code never burned" eval '[ "$(bound_mac "$id")" = none ] && [ "$(code_claimed DLAY01)" = false ] && [ "$(commits_for "$id")" = 0 ]'
}

# -- Round 6: signed transcript v1 (decision 10) -----------------------------
# The wrapper's own signer against a transcript built independently in
# node: pins the byte layout, NUL separators and NUL bytes inside the
# challenge.
case_r6_v1_transcript_bytes() {
  local pub ch="AAEAAgADAAQABQAGAAcACAAJAAoACwAMAA0ADgAPABA" id="0b9a3c1e-2f4d-4a6b-8c7d-9e0f1a2b3c4d" origin="https://preview.example" sig
  pub="$(openssl pkey -in "$T/state/device.key" -pubout -outform DER | tail -c 32 | basenc --base64url | tr -d '=')"
  sig="$(source "$WRAPPER"; eval "$WRAPPER_PATHS"; API_BASE="$origin"; DEVICE_ID="$id"; CHALLENGE="$ch"; sign_transcript claim && printf '%s' "$SIGNATURE")"
  check "a 64-byte signature (86 b64url chars)" test "${#sig}" = 86
  local verify='const c=require("crypto"),[pub,sig,origin,purpose,id,ch]=process.argv.slice(1);
    const key=c.createPublicKey({key:Buffer.concat([Buffer.from("302a300506032b6570032100","hex"),Buffer.from(pub,"base64url")]),format:"der",type:"spki"});
    const m=Buffer.concat([Buffer.from("litgui-device-auth-v1\0"+origin+"\0"+purpose+"\0"+id+"\0"),Buffer.from(ch,"base64url")]);
    process.stdout.write(String(c.verify(null,m,key,Buffer.from(sig,"base64url"))))'
  check "verifies over label 0 origin 0 claim 0 deviceId 0 challenge-bytes (NULs intact)" test "$(node -e "$verify" "$pub" "$sig" "$origin" claim "$id" "$ch")" = true
  check "does not verify for purpose token" test "$(node -e "$verify" "$pub" "$sig" "$origin" token "$id" "$ch")" = false
  check "does not verify for origin + trailing slash" test "$(node -e "$verify" "$pub" "$sig" "$origin/" claim "$id" "$ch")" = false
  check "does not verify for another deviceId" test "$(node -e "$verify" "$pub" "$sig" "$origin" claim "${id%?}5" "$ch")" = false
  check "does not verify as v0 (bare challenge)" test "$(node -e 'const c=require("crypto"),[pub,sig,ch]=process.argv.slice(1);const key=c.createPublicKey({key:Buffer.concat([Buffer.from("302a300506032b6570032100","hex"),Buffer.from(pub,"base64url")]),format:"der",type:"spki"});process.stdout.write(String(c.verify(null,Buffer.from(ch,"base64url"),key,Buffer.from(sig,"base64url"))))' "$pub" "$sig" "$ch")" = false
  local got
  got="$(source "$WRAPPER"; eval "$WRAPPER_PATHS"; API_BASE="$origin"; DEVICE_ID="$id"; CHALLENGE="$ch"; r=0; sign_transcript register || r=$?; printf '%s|%s' "$r" "$SIGNATURE")"
  check "unknown purpose: no signature" test "$got" = "1|"
  check "no signing temp dir left behind" eval '! ls -A "$T/run" | grep -q "^\.sig\."'
}

case_r6_v1_wrapper_pairs() {
  # Default stub: v1 only (v0 refused).
  check "pairs and runs against a v1-only server" pair_running
  check "a recheck happened" wait_for 30 reqs_at_least token 2 200
  check "every claim and token request carried sig v1" \
    eval '[ "$(grep -c "\"ep\":\"\(claim\|token\)\"" "$T/stub/requests.jsonl")" = "$(grep "\"ep\":\"\(claim\|token\)\"" "$T/stub/requests.jsonl" | grep -c "\"sig\":\"v1\"")" ]'
  check "register and challenge bodies unchanged (no sig)" eval '! grep "\"ep\":\"\(register\|challenge\)\"" "$T/stub/requests.jsonl" | grep -q "\"sig\""'
}

case_r6_v1_rejections() {
  local CI='{"error":"code_invalid"}' AF='{"error":"auth_failed"}' id1 id2 out
  id1="$(stub_session 'register')"; id2="$(stub_session 'register')"
  ctl code '{"code":"VONE0001","name":"Den"}' > /dev/null
  # Wrong origin: the server's configured origin differs from the device's base.
  for o in "https://litgui.com" "http://LOCALHOST:1"; do
    ctl auth "{\"origin\":\"$o\"}" > /dev/null
    out="$(stub_session "claim $id1 VONE0001")"
    check "server origin '$o' != device base: 400 auth_failed" test "$out" = "400 $AF"
  done
  # Malformed configured origin (T69 round 4): configuration failure, 503.
  for o in "$BASE/" "${BASE^^}" ""; do
    ctl auth "{\"origin\":\"$o\"}" > /dev/null
    out="$(stub_session "claim $id1 VONE0001")"
    check "malformed server origin '$o': generic 503, never auth_failed" test "$out" = '503 {"error":"Service temporarily unavailable"}'
  done
  ctl auth "{\"origin\":\"$BASE\"}" > /dev/null
  # Wrong purpose: a token-purpose proof on claim.
  out="$(stub_session "challenge_for $id1 token; send_claim $id1 VONE0001")"
  check "token-purpose proof on claim: 400 auth_failed" test "$out" = "400 $AF"
  # Wrong deviceId: a challenge issued for id2, transcript naming id1 (same key).
  out="$(stub_session "challenge_for $id2 claim; DEVICE_ID=$id1; sign_transcript claim; send_claim $id2 VONE0001")"
  check "transcript for another deviceId: 400 auth_failed" test "$out" = "400 $AF"
  # Unknown / absent sig while v0 is refused.
  out="$(stub_session "challenge_for $id1 claim; send_claim $id1 VONE0001 ',\"sig\":\"v2\"'")"
  check "sig v2: 400 auth_failed" test "$out" = "400 $AF"
  out="$(stub_session "challenge_for $id1 claim; send_claim $id1 VONE0001 ',\"sig\":\"v0\"'")"
  check "sig \"v0\" (explicit): 400 auth_failed" test "$out" = "400 $AF"
  out="$(stub_session "claim_v0 $id1 VONE0001")"
  check "v0 proof while v0 is refused: 400 auth_failed" test "$out" = "400 $AF"
  check "nothing committed by any rejected proof" test "$(commits_for "$id1")$(commits_for "$id2")" = 00
  # v1 accepted.
  out="$(stub_session "claim $id1 VONE0001")"
  check "v1 claim accepted: 200" eval '[ "${out%% *}" = 200 ] && [ "$(commits_for "$id1")" = 1 ]'
  out="$(stub_session "challenge_for $id1 token; send_token $id1")"
  check "v1 token accepted: 200" test "$out" = 200
  out="$(stub_session "challenge_for $id1 claim; send_token $id1")"
  check "claim-purpose proof on token: 401" test "$out" = 401
  ctl auth '{"origin":"https://litgui.com"}' > /dev/null
  out="$(stub_session "challenge_for $id1 token; send_token $id1")"
  check "token proof for another origin: 401" test "$out" = 401
  ctl auth "{\"origin\":\"$BASE\"}" > /dev/null
  # v0 still accepted when configured (rollout).
  ctl auth '{"v0":true}' > /dev/null
  ctl code '{"code":"VZER0001","name":"Den"}' > /dev/null
  out="$(stub_session "claim_v0 $id2 VZER0001")"
  check "v0 proof accepted while the server accepts v0: 200" test "${out%% *}" = 200
}

case_r6_v1_relay_preview_to_prod() {
  # $BASE plays a hostile preview origin the device trusts; stub2 plays
  # prod (v0 still accepted there, as during rollout). Preview relays a
  # prod-issued challenge to the device and replays its proof to prod.
  mkdir -p "$T/stub2"; : > "$T/stub2/requests.jsonl"
  node "$HERE/stub-api.mjs" "$T/stub2" &
  local stub2=$! i
  for (( i=0; i<100; i++ )); do [ -s "$T/stub2/port" ] && break; command sleep 0.05; done
  local prod="http://127.0.0.1:$(cat "$T/stub2/port")" AF='{"error":"auth_failed"}' id out pch
  pctl() { printf '%s' "$2" | curl -s -X POST "$prod/__ctl/$1" -H 'Content-Type: application/json' --data-binary @-; }
  pctl auth '{"v0":true}' > /dev/null
  pctl code '{"code":"PROD0001","name":"Den"}' > /dev/null
  id="$(SESSION_BASE="$prod" stub_session 'register')"
  relay() {  # relay <purpose>: preview hands the device a fresh prod challenge, advertising its own origin
    pch="$(curl -s -X POST "$prod/api/devices/challenge" -H 'Content-Type: application/json' -d "{\"deviceId\":\"$id\"}" | sed -n 's/.*"challenge":"\([^"]*\)".*/\1/p')"
    ctl script "{\"endpoint\":\"challenge\",\"responses\":[{\"status\":200,\"body\":{\"challenge\":\"$pch\",\"origin\":\"$BASE\",\"store\":\"$(stub_store)\"}}]}" > /dev/null
  }
  relay claim
  out="$(stub_session "wchallenge $id claim; API_BASE=$prod; send_claim $id PROD0001")"
  check "preview-signed v1 claim proof replayed to prod: 400 auth_failed" test "$out" = "400 $AF"
  relay claim
  out="$(stub_session "wchallenge $id claim; API_BASE=$prod; send_claim $id PROD0001 ''")"
  check "same proof relabelled v0 (prod accepts v0): 400 auth_failed" test "$out" = "400 $AF"
  check "prod never committed" eval '! grep -q "\"ep\":\"commit\"" "$T/stub2/requests.jsonl"'
  out="$(SESSION_BASE="$prod" stub_session "claim $id PROD0001")"
  check "control: the device's own prod-origin proof pairs" test "${out%% *}" = 200
  relay token
  out="$(stub_session "wchallenge $id token; API_BASE=$prod; send_token $id")"
  check "preview-signed v1 token proof replayed to prod: 401" test "$out" = 401
  relay token
  out="$(stub_session "wchallenge $id token; API_BASE=$prod; send_token $id ''")"
  check "relabelled v0 token proof: 401" test "$out" = 401
  out="$(SESSION_BASE="$prod" stub_session "challenge_for $id token; send_token $id")"
  check "control: prod-origin token proof: 200" test "$out" = 200
  kill "$stub2" 2>/dev/null || true; wait "$stub2" 2>/dev/null || true
}

# -- Round 6: tombstones (decision 9), unverified owner (decision 8) ---------
case_r6_tombstone_reentered_expired_code() {
  # A claim never confirmed (503s) outlives its code's issuance; the text
  # is never reissued, so re-entering it is code_invalid (terminal) and
  # the wrapper drops that deviceId; the next code registers afresh.
  WRAPPER_EXTRA="PAIR_CODE_TTL=40; $D1_TRACE"
  ctl code '{"code":"TOMB1234","name":"Den","ttlMs":2000}' > /dev/null
  local t0=$SECONDS out old
  ctl script '{"endpoint":"claim","responses":['"$(n503 12)"']}' > /dev/null
  start_wrapper
  drop_code TOMB1234
  check "unconfirmed claim expires locally (ambiguous)" wait_for 40 eval '[ "$(claim_field 2)" = expired ] && [ "$(claim_field 9)" = 1 ]'
  old="$(claim_field 4)"
  while [ $(( SECONDS - t0 )) -lt 3 ]; do command sleep 0.2; done   # issuance expired server-side
  out="$(ctl code '{"code":"TOMB1234","name":"Other owner"}')"
  check "the stub refuses to reissue the text" test "$out" = '{"error":"tombstoned"}'
  ctl script '{"endpoint":"claim","responses":[],"replace":true}' > /dev/null
  local n; n="$(reqs claim)"
  drop_code TOMB1234
  check "re-entered old code: retried for the same deviceId, then 400 code_invalid" \
    wait_for 30 eval 'log_has "Same code as an unconfirmed claim" && [ "$(reqs claim 400)" = 1 ] && state_is error'
  check "that claim was for the old deviceId" test "$(req_field claim $(( n + 1 )) deviceId)" = "$old"
  check "terminal: record (code -> deviceId) dropped, nothing committed" eval '[ ! -e "$T/state/claim" ] && [ "$(commits_for "$old")" = 0 ] && log_has "Claim rejected (HTTP 400)"'
  ctl code '{"code":"NEXT1234","name":"Den"}' > /dev/null
  drop_code NEXT1234
  check "next code: new register, new deviceId, pairs" wait_for 30 eval 'cf_starts_at_least 1 && state_is running'
  check "the dropped deviceId is not reused" eval '[ "$(reqs register)" = 2 ] && [ "$(device_id)" != "$old" ] && [ "$(req_field claim "$(reqs claim)" deviceId)" = "$(device_id)" ]'
}

case_r6_unverified_owner_terminal() {
  # Decision 8: an unverified owner's code is 400 code_invalid -- terminal
  # for the wrapper, nothing burned or bound; verifying later changes
  # nothing for that deviceId.
  ctl code '{"code":"UNVR1234","name":"Den","unverified":true}' > /dev/null
  start_wrapper
  drop_code UNVR1234
  check "400 code_invalid -> pairable error" wait_for 30 eval 'state_is error && [ "$(reqs claim 400)" = 1 ]'
  local id; id="$(device_id)"
  check "record dropped; code not burned; nothing bound" eval '[ ! -e "$T/state/claim" ] && [ "$(code_claimed UNVR1234)" = false ] && [ "$(commits_for "$id")" = 0 ]'
  ctl verify '{"code":"UNVR1234"}' > /dev/null
  command sleep 1.5
  check "no further claim for that deviceId" test "$(reqs claim)" = 1
}

case_r5_stub_expiry_in_burn() {
  local CI='{"error":"code_invalid"}' id
  id="$(stub_session 'register')"
  ctl code '{"code":"EXPB01","name":"Den","ttlMs":4000}' > /dev/null
  ctl script '{"endpoint":"claim","responses":[{"real":true,"commitDelayMs":8000}]}' > /dev/null
  check "held request that outlives the code's expiry: code_invalid, no burn" \
    eval '[ "$(stub_session "claim $id EXPB01")" = "400 $CI" ] && [ "$(code_claimed EXPB01)" = false ] && [ "$(commits_for "$id")" = 0 ]'
}

case_r5_stub_reread_requires_binding() {
  local CI='{"error":"code_invalid"}' id1 id2 out
  id1="$(stub_session 'register')"; id2="$(stub_session 'register')"
  ctl code '{"code":"RERD01","name":"Den"}' > /dev/null
  ctl script '{"endpoint":"claim","responses":[{"real":true,"commitDelayMs":6000}]}' > /dev/null
  stub_session "claim $id1 RERD01" > "$T/held.out" &
  local held=$!
  wait_for 20 eval 'grep -q "\"ep\":\"claim-held\"" "$T/stub/requests.jsonl"' || true
  out="$(stub_session "claim $id2 RERD01")"
  check "another device burns the code meanwhile" test "${out%% *}" = 200
  wait "$held"
  check "held request's 0-row burn re-reads: not bound -> code_invalid" test "$(cat "$T/held.out")" = "400 $CI"
  check "id1 never bound" test "$(bound_mac "$id1")" = none
}

case_r5_stub_batch_fault() {
  local id out
  id="$(stub_session 'register')"
  ctl code '{"code":"BTCH01","name":"Den"}' > /dev/null
  ctl fault '{"batch":1}' > /dev/null
  out="$(stub_session "claim $id BTCH01; printf '|%s' \"\$HTTP_RETRY_AFTER\"")"
  check "claim batch fault: middleware 503 + Retry-After 5, nothing committed" \
    eval '[ "$out" = "503 {\"error\":\"Service temporarily unavailable\"}|5" ] && [ "$(commits_for "$id")" = 0 ]'
  out="$(stub_session "claim $id BTCH01")"
  check "retry commits" test "${out%% *}" = 200
}

# -- Round 7: legacy origin migration order (CombReview1 #6) -----------------
case_r7_legacy_migration_interrupted() {
  # Upgrade with a matching legacy record: a stop before api-origin is
  # published, or between publishing it and removing the legacy record,
  # never clears the healthy identity; the next start finishes.
  pair_running || { bad "setup pair"; return; }
  local p
  for p in origin legacy; do
    stop_wrapper
    rm -f "$T/state/api-origin" "$T/crashed"; echo "$BASE" > "$T/state/api-base"
    : > "$T/wrapper.log"
    if [ "$p" = origin ]; then
      WRAPPER_EXTRA='eval "origw_$(declare -f write_file_durable)"; write_file_durable() { if [ "$1" = "$ORIGIN_FILE" ] && [ ! -e "$T/crashed" ]; then touch "$T/crashed"; kill -KILL $BASHPID; fi; origw_write_file_durable "$@"; }'
    else
      WRAPPER_EXTRA='eval "origr_$(declare -f durable_rm)"; durable_rm() { if [ "$1" = "$LEGACY_API_BASE_FILE" ] && [ ! -e "$T/crashed" ]; then touch "$T/crashed"; kill -KILL $BASHPID; fi; origr_durable_rm "$@"; }'
    fi
    start_wrapper
    if wait_for 20 eval '[ -e "$T/crashed" ] && wrapper_exited'; then
      ok "$p: killed mid-migration"; exit_code > /dev/null
    else
      bad "$p: killed mid-migration"; stop_wrapper
    fi
    check "$p: identity intact after the kill" identity_intact
    start_wrapper
    check "$p: restart keeps the identity and runs" wait_for 30 eval 'state_is running && identity_intact && ! log_has "starting unpaired"'
    check "$p: origin published, legacy record gone" eval '[ "$(cat "$T/state/api-origin")" = "$BASE" ] && [ ! -e "$T/state/api-base" ]'
  done
}

# -- Round 7: origin-tagged pairing drop (CombSecCodex1 F7) ------------------
case_r7_drop_tag_checked() {
  ctl code '{"code":"TAGG1234","name":"Den"}' > /dev/null
  start_wrapper
  check "idle" wait_for 20 state_is idle
  drop_code TAGG1234 "https://other-origin.invalid"
  check "tag for another origin: discarded, pairable error" wait_for 20 eval 'log_has "queued for another API origin" && state_is error && no_drop'
  printf 'TAGG1234\n' > "$T/pair/code"
  check "untagged drop (older plugin): discarded" wait_for 20 eval 'log_has "untagged pairing code" && [ ! -e "$T/pair/code" ]'
  check "nothing sent for either" test "$(total_reqs)" = 0
  drop_code TAGG1234
  check "tag naming this API base: pairs" wait_for 30 eval 'cf_starts_at_least 1 && state_is running'
}

# A drop in an ordinary file (an older plugin still loaded in Volumio),
# even tagged for this origin: deleted, never read or sent.
case_t59_drop_file_never_read() {
  ctl code '{"code":"OLDP1234","name":"Den"}' > /dev/null
  start_wrapper
  check "idle" wait_for 20 state_is idle
  DROP_FILE=1 drop_code OLDP1234
  check "deleted, asked to enter it again" wait_for 20 eval 'state_is error && no_drop'
  command sleep 1
  check "nothing sent" test "$(total_reqs)" = 0
}

case_r7_first_start_untagged_queued_code() {
  # F7: an unpaired legacy install (no api-origin, no identity) with a
  # queued untagged code starts against a different base: never sent.
  echo "https://other-origin.invalid" > "$T/state/api-base"
  printf 'QUEU5678\n' > "$T/pair/code"
  ctl code '{"code":"QUEU5678","name":"Den"}' > /dev/null
  start_wrapper
  check "queued file discarded at first start" wait_for 20 eval 'state_is idle && no_drop'
  command sleep 1
  check "nothing sent" test "$(total_reqs)" = 0
}

case_r7_publisher_rename_after_origin_reset() {
  # The publisher read the old status and the OLD api-base; the wrapper
  # resets for the new base (discarding the queue); the publisher's
  # rename then lands: its old-origin tag is rejected.
  echo "https://old-origin.invalid" > "$T/state/api-origin"
  ctl code '{"code":"LATE1234","name":"Den"}' > /dev/null
  start_wrapper
  check "origin reset to the new base" wait_for 20 eval 'log_has "API base changed" && state_is idle'
  drop_code LATE1234 "https://old-origin.invalid"
  check "late old-origin drop discarded" wait_for 20 eval 'log_has "queued for another API origin" && no_drop'
  command sleep 1
  check "nothing sent" test "$(total_reqs)" = 0
}

# -- Round 7: origin handshake (challenge 200 "origin") ----------------------
case_r7_origin_mismatch_on_claim() {
  WRAPPER_EXTRA="$D1_TRACE"
  ctl code '{"code":"MISM1234","name":"Den"}' > /dev/null
  ctl auth '{"origin":"https://litgui.com"}' > /dev/null
  start_wrapper
  drop_code MISM1234
  check "server_mismatch (non-pairable), claim never sent" wait_for 30 eval 'traced "server_mismatch|server origin does not match this device'"'"'s API base" && [ "$(reqs challenge)" -ge 2 ] && [ "$(reqs claim)" = 0 ]'
  check "logs both hostnames only" eval 'log_has "Server signing origin (litgui.com) does not match this device'"'"'s API base (127.0.0.1)" && ! grep -q "https://litgui.com" "$T/wrapper.log"'
  check "the pending record kept, not ambiguous" eval '[ "$(claim_field 2)" = pending ] && [ "$(claim_field 9)" = 0 ]'
  ctl auth "{\"origin\":\"$BASE\"}" > /dev/null
  check "origin matches again: pairs with the same deviceId" wait_for 40 eval 'cf_starts_at_least 1 && state_is running && [ "$(reqs register)" = 1 ]'
}

case_r7_origin_mismatch_on_token_never_clears() {
  WRAPPER_EXTRA="$D1_TRACE"
  pair_running || { bad "setup pair"; return; }
  local t0 c0 n
  # change the origin right after a recheck's token 200, not between a recheck's challenge
  # and its token request (that 401 would be the server's correct answer to a proof signed
  # for the old origin; T73's AI-file write lengthens each fetch enough to hit that window)
  n="$(reqs token 200)"
  wait_for 30 eval '[ "$(reqs token 200)" -gt '"$n"' ]' || bad "no recheck completed"
  t0="$(reqs token)"; c0="$(reqs challenge)"
  ctl auth '{"origin":"https://litgui.com"}' > /dev/null
  check "rechecks: many mismatches, no token request" wait_for 60 eval '[ "$(reqs challenge)" -ge $(( c0 + 6 )) ] && [ "$(reqs token)" = "$t0" ]'
  check "tunnel stays up, identity intact, status server_mismatch" eval 'cf_running && [ "$(cf_starts)" = 1 ] && identity_intact && state_is server_mismatch && ! log_has "REVOKED"'
  stop_wrapper
  c0="$(reqs challenge)"
  start_wrapper
  check "restart under mismatch: no token request after many polls" wait_for 60 eval '[ "$(reqs challenge)" -ge $(( c0 + 6 )) ] && [ "$(reqs token)" = "$t0" ]'
  check "identity intact, no tunnel, server_mismatch" eval 'identity_intact && [ "$(cf_starts)" = 1 ] && state_is server_mismatch && ! log_has "Revoke"'
  ctl auth "{\"origin\":\"$BASE/\"}" > /dev/null
  c0="$(reqs challenge 503)"
  check "malformed server origin (503 everywhere): identity intact" wait_for 30 eval '[ "$(reqs challenge 503)" -ge $(( c0 + 3 )) ] && identity_intact && [ "$(reqs token)" = "$t0" ]'
  ctl auth "{\"origin\":\"$BASE\"}" > /dev/null
  check "origin fixed: running again with the same identity" wait_for 40 eval 'cf_starts_at_least 2 && state_is running && identity_intact'
}

case_r7_origin_absent_pre_round4_server() {
  # A server without the handshake (v0-only, or rolled back below round
  # 4): no origin in the challenge 200 -> nothing signed, nothing sent,
  # for a claim and for an armed identity.
  WRAPPER_EXTRA="$D1_TRACE"
  pair_running || { bad "setup pair"; return; }
  local t0; t0="$(reqs token)"
  stop_wrapper
  ctl auth '{"advertise":false}' > /dev/null
  start_wrapper
  check "armed identity: no token request, server_mismatch" wait_for 40 eval '[ "$(reqs challenge)" -ge 6 ] && [ "$(reqs token)" = "$t0" ] && state_is server_mismatch'
  check "logged as no server origin" log_has "Server signing origin ((none))"
  check "identity intact, no revoke" eval 'identity_intact && ! log_has "Revoke"'
}

case_r7_origin_match_signs() {
  check "pairs: the challenge 200 names this API base" pair_running
  check "every challenge 200 carried origin = the API base" \
    eval '[ "$(grep -c "\"ep\":\"challenge\",\"status\":200" "$T/stub/requests.jsonl")" -ge 2 ]'
  local got; got="$(challenge_field origin)"
  check "stub advertises its configured origin" test "$got" = "$BASE"
  got="$(curl -s -X POST "$BASE/api/devices/challenge" -H 'Content-Type: application/json' -d '{"deviceId":"x"}' -o /dev/null -w '%{http_code}')"
  check "stub refuses a deviceId that is not UUID-shaped (as T69 round 4)" test "$got" = 400
}

# -- Round 8: pairing bound to the wrapper's active origin (CombReview2 P2) --
case_r8_status_names_active_origin() {
  start_wrapper
  check "idle status names the published origin" wait_for 20 eval 'state_is idle && [ "$(status_get origin)" = "$BASE" ]'
  stop_wrapper
  echo "https://new-origin.invalid" > "$T/conf/api-base"
  WRAPPER_EXTRA='eval "origc_$(declare -f check_origin)"; check_origin() { echo "$(status_get_raw)" > "$T/status.before-origin"; origc_check_origin; }; status_get_raw() { cat "$RUN_DIR/status.json"; }'
  start_wrapper
  check "after an api-base change the idle status names the new origin" wait_for 20 eval 'state_is idle && [ "$(status_get origin)" = "https://new-origin.invalid" ]'
  check "before publishing, the status is non-pairable with no origin" \
    eval 'grep -q "\"state\":\"starting\"" "$T/status.before-origin" && grep -q "\"origin\":\"\"" "$T/status.before-origin"'
}

# -- Round 8: revoked stays the state under a mismatch (CombSecGLM2 #4) ------
case_r8_revoke_confirmation_mismatch_stays_revoked() {
  # (slow rechecks: the scripts below are queued before the next one)
  WRAPPER_EXTRA="RECHECK_INTERVAL=300; $D1_TRACE"
  pair_running || { bad "setup pair"; return; }
  local bad='{"status":200,"body":{"challenge":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","origin":"https://litgui.com","store":"'"$(stub_store)"'"}}'
  ctl script '{"endpoint":"challenge","responses":[{"real":true},'"$bad,$bad,$bad"']}' > /dev/null
  script_token '[{"status":401,"body":{"error":"Unauthorized"}}]'
  check "confirmation hit three mismatches, then resumed" wait_for 60 eval 'cf_starts_at_least 2 && state_is running'
  check "status stayed revoked with the mismatch in the detail" \
    traced "revoked|verifying with server -- server origin does not match this device's API base"
  check "never server_mismatch while the tunnel was down" eval '! grep -q "^server_mismatch|" "$T/status.trace"'
  check "identity intact; one 401 only" eval 'identity_intact && [ "$(reqs token 401)" = 1 ]'
}

# -- Round 8: store identity (decision 13) ------------------------------------
case_r8_store_recorded_at_claim() {
  WRAPPER_EXTRA='eval "origs_$(declare -f api_post)"; api_post() { if [ "$1" = /api/devices/token ]; then if [ -s "$STORE_FILE" ]; then echo store; else echo -; fi >> "$T/store.trace"; fi; origs_api_post "$@"; }'
  check "pairs" pair_running
  check "store recorded with the identity at claim success" test "$(cat "$T/state/store")" = "$(device_id) $(stub_store)"
  check "recorded before the first token request" test "$(head -n1 "$T/store.trace")" = store
  check "not re-recorded by a token 200 (no adoption log)" eval '! log_has "Recorded the server data store"'
}

case_r8_store_mismatch_never_clears() {
  # A valid but wrong database behind the right origin: it advertises
  # another store and does not know the device (would answer 401s).
  WRAPPER_EXTRA="$D1_TRACE"
  pair_running || { bad "setup pair"; return; }
  local id t0 c0 st0; id="$(device_id)"; st0="$(stub_store)"
  ctl auth '{"store":"OTHERSTOREOTHERSTOREOTHERSTOREOTHERSTOREOTH"}' > /dev/null
  command sleep 1   # a recheck already past its challenge finishes first
  t0="$(reqs token)"; c0="$(reqs challenge)"
  ctl revoke "{\"deviceId\":\"$id\"}" > /dev/null
  check "rechecks: many store mismatches, no token request" wait_for 60 eval '[ "$(reqs challenge)" -ge $(( c0 + 6 )) ] && [ "$(reqs token)" = "$t0" ]'
  check "tunnel up, identity intact, server_mismatch" eval 'cf_running && identity_intact && state_is server_mismatch && ! log_has "REVOKED"'
  check "logs an 8-character store prefix only" eval 'log_has "Server data store (OTHERSTO) does not match this device'"'"'s pairing (${st0:0:8})" && ! log_has "OTHERSTOREOTHERSTORE"'
  stop_wrapper
  c0="$(reqs challenge)"
  start_wrapper
  check "restart: still no token request after many polls" wait_for 60 eval '[ "$(reqs challenge)" -ge $(( c0 + 6 )) ] && [ "$(reqs token)" = "$t0" ]'
  check "identity and store record intact" eval 'identity_intact && [ "$(cat "$T/state/store")" = "$id $st0" ] && ! log_has "Revoke"'
}

case_r8_store_absent_pre_round5_server() {
  WRAPPER_EXTRA="$D1_TRACE"
  pair_running || { bad "setup pair"; return; }
  local t0; t0="$(reqs token)"
  stop_wrapper
  ctl auth '{"store":null}' > /dev/null
  start_wrapper
  check "armed identity, no store advertised: no token request, server_mismatch" wait_for 40 eval '[ "$(reqs challenge)" -ge 6 ] && [ "$(reqs token)" = "$t0" ] && state_is server_mismatch'
  check "logged as no server store; identity intact" eval 'log_has "Server data store ((none))" && identity_intact'
  stop_wrapper
  rm -rf "$T/state/"{claimed,has-fetched,device-id,store} "$T/run/status.json"
  : > "$T/status.trace"
  ctl code '{"code":"NOST1234","name":"Den"}' > /dev/null
  start_wrapper
  drop_code NOST1234
  check "claim on a server without store: nothing sent" wait_for 30 eval 'traced "server_mismatch|server data store does not match this device'"'"'s pairing" && [ "$(reqs claim)" = 1 ]'
}

case_r8_legacy_identity_adopts_store() {
  WRAPPER_EXTRA="$D1_TRACE"
  pair_running || { bad "setup pair"; return; }
  local id; id="$(device_id)"
  stop_wrapper
  echo "00000000-0000-4000-8000-0000000000ee $(stub_store)" > "$T/state/store"   # another identity's record
  start_wrapper
  check "first matching token 200 adopts the store" wait_for 30 eval 'log_has "Recorded the server data store" && [ "$(cat "$T/state/store")" = "$id $(stub_store)" ]'
  check "running" wait_for 10 state_is running
  ctl auth '{"store":"OTHERSTOREOTHERSTOREOTHERSTOREOTHERSTOREOTH"}' > /dev/null
  command sleep 1   # a recheck already past its challenge finishes first
  local t0 c0; t0="$(reqs token)"; c0="$(reqs challenge)"
  check "after adoption a different store is a mismatch" wait_for 40 eval '[ "$(reqs challenge)" -ge $(( c0 + 3 )) ] && state_is server_mismatch && [ "$(reqs token)" = "$t0" ] && identity_intact'
}

# -- Round 9: store echo on claim and token; store in the claim record -------
case_r9_store_echo_sent() {
  WRAPPER_EXTRA="$CLAIM_DISPATCH_TRACE"
  check "pairs" pair_running
  check "a recheck happened" wait_for 30 reqs_at_least token 2 200
  local st; st="$(stub_store)"
  check "every claim and token request echoed the challenge's store" \
    eval '[ "$(grep -c "\"ep\":\"\(claim\|token\)\"" "$T/stub/requests.jsonl")" = "$(grep "\"ep\":\"\(claim\|token\)\"" "$T/stub/requests.jsonl" | grep -c "\"store\":\"$st\"")" ]'
  check "the claim record held the store before the claim was sent" \
    test "$(head -n1 "$T/dispatch.log" | awk '{print $NF}')" = "$st"
}

case_r9_split_routing_token_never_401() {
  # Challenge served by the intended database (store matches), token
  # routed to another one that does not know the device: the echoed
  # store makes it a 503, never a 401.
  WRAPPER_EXTRA="$D1_TRACE"
  pair_running || { bad "setup pair"; return; }
  local id t0; id="$(device_id)"; t0="$(reqs token 503)"
  ctl auth '{"verifierStore":"OTHERSTOREOTHERSTOREOTHERSTOREOTHERSTOREOTH"}' > /dev/null
  ctl revoke "{\"deviceId\":\"$id\"}" > /dev/null
  check "token requests answered 503 by the other database" wait_for 60 eval '[ "$(reqs token 503)" -ge $(( t0 + 4 )) ]'
  check "never a 401; identity intact; tunnel up" eval '[ "$(reqs token 401)" = 0 ] && identity_intact && cf_running && ! log_has "REVOKED"'
}

case_r9_final_record_pins_store() {
  # A confirmed claim whose store file was never written (restart in
  # "final"): the record carries the store, so finalisation pins it and
  # a wrong store before the first token 200 is a mismatch.
  WRAPPER_EXTRA="$D1_TRACE"
  pair_running || { bad "setup pair"; return; }
  stop_wrapper
  local id st t0 c0; id="$(device_id)"; st="$(stub_store)"; t0="$(reqs token)"; c0="$(reqs challenge)"
  rm -f "$T/state/claimed" "$T/state/has-fetched" "$T/state/store" "$T/run/status.json"
  printf 'v3 final %s %s PAIR1234 boot-1 %s %s 0 0 %s\n' "$BASE" "$id" $(( $(mono_harness) + 300 )) $(( $(date +%s) + 300 )) "$st" > "$T/state/claim"
  ctl auth '{"store":"OTHERSTOREOTHERSTOREOTHERSTOREOTHERSTOREOTH"}' > /dev/null
  start_wrapper
  check "finalised locally with the record's store" wait_for 30 eval 'log_has "was confirmed -- finishing it" && [ "$(cat "$T/state/store" 2>/dev/null)" = "$id $st" ]'
  check "wrong store before the first token 200: server_mismatch, no token request" \
    wait_for 40 eval '[ "$(reqs challenge)" -ge $(( c0 + 4 )) ] && state_is server_mismatch && [ "$(reqs token)" = "$t0" ]'
  check "identity intact; never treated as store-unknown" eval 'identity_intact && ! log_has "store unknown"'
  stop_wrapper
  printf 'v3 pending %s %s PAIR1234 boot-1 1 1 0 0 bad!store\n' "$BASE" "$id" > "$T/state/claim"
  rm -f "$T/state/claimed"
  start_wrapper
  check "a v3 record with a malformed store is discarded" wait_for 20 eval 'log_has "Unreadable claim record" && [ ! -e "$T/state/claim" ]'
}

case_r9_store_unknown_logged_once() {
  pair_running || { bad "setup pair"; return; }
  stop_wrapper
  rm -f "$T/state/store"
  start_wrapper
  check "adopted on the first token 200" wait_for 30 eval 'log_has "Recorded the server data store" && wait_for 10 reqs_at_least token 4 200'
  check "store-unknown logged exactly once" test "$(grep -c "store unknown for this identity" "$T/wrapper.log")" = 1
}

case_r9_stub_store_echo() {
  local id out st; st="$(stub_store)"
  id="$(stub_session 'register')"
  ctl code '{"code":"ECHO0001","name":"Den"}' > /dev/null
  out="$(stub_session "challenge_for $id claim; send_claim $id ECHO0001 ',\"sig\":\"v1\",\"store\":\"OTHERSTOREOTHERSTORE\"'; printf '|%s' \"\$HTTP_RETRY_AFTER\"; send_claim $id ECHO0001 ',\"sig\":\"v1\",\"store\":\"$st\"'")"
  check "claim: wrong store -> generic 503 + Retry-After 5 before auth; the same proof then succeeds (challenge not consumed)" \
    eval '[[ "$out" == "503 {\"error\":\"Service temporarily unavailable\"}|5200 "* ]]'
  out="$(stub_session "challenge_for $id token; send_token $id ',\"sig\":\"v1\",\"store\":\"bad\"'; send_token $id ',\"sig\":\"v1\",\"store\":\"$st\"'")"
  check "token: malformed store -> 503 (not 401); matching store -> 200" test "$out" = 503200
  out="$(stub_session "challenge_for $id token; send_token $id")"
  check "token without a store member: unchanged (200)" test "$out" = 200
}

# -- Round 10: stub body admission matches production ------------------------
raw_post() {  # raw_post <endpoint> <raw body> -> "<status> <body>"
  local out
  out="$(printf '%s' "$2" | curl -s -X POST "$BASE/api/devices/$1" -H 'Content-Type: application/json' --data-binary @- -w '\n%{http_code}')"
  printf '%s %s' "${out##*$'\n'}" "${out%$'\n'*}"
}

case_r10_stub_non_object_bodies() {
  local b ep out other='OTHERSTOREOTHERSTOREOTHERSTOREOTHERSTOREOTH'
  for b in '5' '"x"' 'true' 'null' '[]' "[{\"store\":\"$other\"}]"; do
    out="$(raw_post claim "$b")"
    check "claim body $b: 400 auth_failed (no store member on a non-object)" test "$out" = '400 {"error":"auth_failed"}'
    out="$(raw_post token "$b")"
    check "token body $b: 400 deviceId is required" test "$out" = '400 {"error":"deviceId is required"}'
  done
  for ep in claim token; do
    check "$ep invalid JSON: 400 Invalid JSON" test "$(raw_post "$ep" '{')" = '400 {"error":"Invalid JSON"}'
    check "$ep empty body: 400 Invalid JSON" test "$(raw_post "$ep" '')" = '400 {"error":"Invalid JSON"}'
    check "$ep object with a different store: still the 503" test "$(raw_post "$ep" "{\"store\":\"$other\"}")" = '503 {"error":"Service temporarily unavailable"}'
  done
  ctl auth "{\"origin\":\"$BASE/\"}" > /dev/null
  check "malformed configured origin: a primitive body still gets the 503 first" test "$(raw_post token 5)" = '503 {"error":"Service temporarily unavailable"}'
  ctl auth "{\"origin\":\"$BASE\"}" > /dev/null
  check "stub still serving afterwards" test -n "$(challenge_field challenge)"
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
  check "says why and that it goes on" test "$(status_get state)|$(status_get detail)" = "error|no internet connection, or the download server can't be reached; the player keeps trying"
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
    if json_parse "$1" name; then DEVICE_NAME="$(json_str_raw name)"; else DEVICE_NAME=""; fi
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
  args="$(source "$WRAPPER"; RUN_DIR="$T/run"; curl() { printf '%s ' "$@" > "$T/curl-args"; }; API_BASE=x; api_post /p '{}'; cat "$T/curl-args")"
  check "api_post passes --connect-timeout 10 --max-time 20" eval '[[ "$args" == *"--connect-timeout 10 --max-time 20 "* ]]'
  check "api_post caps the body while receiving (--max-filesize 65536)" eval '[[ "$args" == *"--max-filesize 65536 "* ]]'
  args="$(source "$WRAPPER"; RUN_DIR="$T/run"; curl() { printf '%s ' "$@" > "$T/curl-args"; }; API_BASE=x; mono_now; HTTP_DEADLINE=$(( NOW + 5 )); api_post /p '{}'; cat "$T/curl-args")"
  check "--max-time is capped to the pending deadline" eval '[[ "$args" == *"--max-time 5 "* || "$args" == *"--max-time 4 "* ]]'
  args="$(source "$WRAPPER"; RUN_DIR="$T/run"; curl() { echo CALLED; }; API_BASE=x; mono_now; HTTP_DEADLINE=$NOW; api_post /p '{}'; printf '%s|%s' "$HTTP_CODE" "$HTTP_BODY")"
  check "no call at all once the deadline has passed" test "$args" = "000|"
  check "no response temp dir left behind" eval '! ls -A "$T/run" | grep -q "^\.http\."'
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

# basenc / openssl as on Volumio 3
NO_BASENC='command() { if [ "$*" = "-v basenc" ]; then return 1; fi; builtin command "$@"; }'
OLD_OPENSSL='openssl() { if [ "$*" = "pkeyutl -help" ]; then echo "Usage: pkeyutl [options]"; else command openssl "$@"; fi; }'
case_t59_needs_volumio_4() {
  local tools
  for tools in "$NO_BASENC" "$OLD_OPENSSL"; do
    rm -f "$T/run/status.json"
    WRAPPER_EXTRA="$tools; ensure_cloudflared() { touch \"\$T/downloaded\"; }"
    start_wrapper
    wait_for 30 wrapper_exited
    stop_wrapper
    check "ends, no restart" test "$WRAPPER_RC" = 0
    check "says why" test "$(status_get state)|$(status_get detail)|$(status_get claimed)" = "unsupported|needs Volumio 4|false"
    check "nothing downloaded, nothing asked" eval '[ ! -e "$T/downloaded" ] && [ "$(total_reqs)" = 0 ]'
  done
  WRAPPER_EXTRA=""
  pair_running || { bad "setup pair"; return; }
  stop_wrapper
  WRAPPER_EXTRA="$OLD_OPENSSL"
  start_wrapper
  check "a linked player never ends up there" wait_for 30 eval 'cf_starts_at_least 2 && state_is running'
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

# -- T71 B-1: token 402 lapsed ------------------------------------------------
# Identity files as bytes (existence included): must never change while lapsed.
ident_sum() {
  local f
  for f in device-id device.key claimed has-fetched store api-origin; do
    if [ -e "$T/state/$f" ]; then echo "$f"; cat "$T/state/$f"; else echo "$f:absent"; fi
  done | sha256sum | cut -d' ' -f1
}
# Every status write (state|detail) into $T/status.trace (no fetch tracing: combines with POLL_TRACE).
STATUS_TRACE='eval "origs_$(declare -f status_write)"; status_write() { echo "$1|${2:-}" >> "$T/status.trace"; origs_status_write "$@"; }'
set_access() { ctl access "{\"deviceId\":\"$(dev)\",\"access\":\"$1\"${2:+,\"retryAfter\":$2}}" > /dev/null; }
# 1-based index of the first token request answered 402 (= its line in $T/polls).
first_402() { grep '"ep":"token"' "$T/stub/requests.jsonl" | grep -n '"status":402' | head -n1 | cut -d: -f1; }

case_t71_lapsed_first_fetch() {
  WRAPPER_EXTRA="$POLL_TRACE"
  pair_running || { bad "setup pair"; return; }
  stop_wrapper
  local before; before="$(ident_sum)"
  set_access subscription_required
  : > "$T/polls"
  start_wrapper
  check "first fetch 402 -> status lapsed, detail subscription_required" wait_for 30 eval 'state_is lapsed && [ "$(status_get detail)" = subscription_required ]'
  check "keeps polling, no exit (no systemd restart loop)" wait_for 40 eval '[ "$(reqs token 402)" -ge 2 ] && wrapper_alive'
  check "paced by the server's Retry-After 840 (got $(poll_delta 2))" in_range "$(poll_delta 2)" 840 846
  check "no tunnel started while lapsed" test "$(cf_starts)" = 1
  check "identity files byte-identical" test "$(ident_sum)" = "$before"
  check "logged once per transition" test "$(grep -c 'Remote access suspended by the server (subscription_required)' "$T/wrapper.log")" = 1
  set_access ok
  check "next 200 -> tunnel starts, running" wait_for 40 eval 'cf_starts_at_least 2 && state_is running'
  check "with that response's token" test "$(cf_last_token)" = "tok-$(dev)"
  check "restoration logged" log_has "Remote access restored by the server"
  check "identity still byte-identical" test "$(ident_sum)" = "$before"
}

case_t71_lapsed_recheck_stops_tunnel() {
  WRAPPER_EXTRA="$POLL_TRACE"
  pair_running || { bad "setup pair"; return; }
  local before; before="$(ident_sum)"
  set_access device_limit 300
  check "recheck 402 -> cloudflared stopped, status lapsed / device_limit" wait_for 40 eval 'cf_none_running && state_is lapsed && [ "$(status_get detail)" = device_limit ]'
  check "stop was SIGTERM-first (fake logs the stop)" grep -q "^stop pid=" "$FAKE_CF_LOG"
  local k; k="$(first_402)"
  check "next fetch only after the Retry-After (no immediate extra fetch)" wait_for 40 polls_at_least $(( k + 1 ))
  check "  ... 300 s later (got $(poll_delta $(( k + 1 ))))" in_range "$(poll_delta $(( k + 1 )))" 300 306
  check "no restart while lapsed" test "$(cf_starts)" = 1
  check "identity files byte-identical" test "$(ident_sum)" = "$before"
  check "wrapper alive" wrapper_alive
  set_access ok
  check "re-entitled: next 200 restarts the tunnel with that token, running" wait_for 40 eval 'cf_starts_at_least 2 && state_is running && [ "$(cf_last_token)" = "tok-$(dev)" ]'
  check "no re-register, same device" test "$(reqs register)" = 1
}

case_t71_lapsed_confirm_revoke_not_cleared() {
  WRAPPER_EXTRA="$POLL_TRACE"
  pair_running || { bad "setup pair"; return; }
  local before; before="$(ident_sum)"
  script_token '[{"status":401,"body":{"error":"Unauthorized"}}]'
  set_access subscription_required 120
  check "401 then a 402 at the confirmation: revoke NOT confirmed" wait_for 40 log_has "Revoke NOT confirmed (402"
  check "status lapsed, tunnel down" wait_for 10 eval 'state_is lapsed && cf_none_running'
  check "identity kept (byte-identical), never cleared" test "$(ident_sum)" = "$before"
  check "no 'Revoke CONFIRMED'" eval '! log_has "Revoke CONFIRMED"'
  local k; k="$(first_402)"
  check "token loop waits the 402's Retry-After before fetching" wait_for 40 polls_at_least $(( k + 1 ))
  check "  ... 120 s (got $(poll_delta $(( k + 1 ))))" in_range "$(poll_delta $(( k + 1 )))" 120 126
  set_access ok
  check "resumes on 200" wait_for 40 eval 'cf_starts_at_least 2 && state_is running'
}

case_t71_402_without_flag_is_other() {
  WRAPPER_EXTRA="$STATUS_TRACE"
  pair_running || { bad "setup pair"; return; }
  script_token '[{"status":402,"body":{"lapsed":true}},{"status":402,"body":{"lapsed":"true","code":"device_limit"}},{"status":402,"body":"{not json"},{"status":402,"body":{"lapsed":true,"code":7}},{"status":402,"body":{"error":"x","code":"device_limit"}}]'
  check "five unflagged/malformed 402 rechecks consumed" wait_for 60 eval '[ "$(reqs token 402)" = 5 ]'
  check "tunnel never touched (recheck 'other')" eval '[ "$(cf_starts)" = 1 ] && cf_running'
  check "never treated as lapsed" eval '! log_has "Remote access suspended" && ! grep -q "^lapsed|" "$T/status.trace"'
  stop_wrapper
  script_token '[{"status":402,"body":{"error":"Payment required"}}]'
  start_wrapper
  check "first fetch: an unflagged 402 keeps today's 'other' path (exit 1)" wait_for 30 wrapper_exited
  check "  exit code 1" test "$(exit_code)" = 1
}

case_t71_lapsed_retry_after_clamped() {
  WRAPPER_EXTRA="$POLL_TRACE
$STATUS_TRACE"
  pair_running || { bad "setup pair"; return; }
  stop_wrapper
  : > "$T/polls"
  local L='{"error":"Remote access suspended","code":"subscription_required","lapsed":true}'
  script_token "[{\"status\":402,\"body\":$L,\"headers\":{\"Retry-After\":\"0\"}},{\"status\":402,\"body\":$L,\"headers\":{\"Retry-After\":\"99999\"}},{\"status\":402,\"body\":$L},{\"status\":402,\"body\":{\"error\":\"x\",\"code\":\"brand_new_reason\",\"lapsed\":true},\"headers\":{\"Retry-After\":\"90\"}}]"
  start_wrapper
  # ~3770 virtual seconds = ~750 harness sleep steps; each costs real forks on Windows (T71 round 3: 90 s was too short under load)
  check "five fetches" wait_for 600 polls_at_least 5
  check "Retry-After 0 -> 60 (got $(poll_delta 2))" in_range "$(poll_delta 2)" 60 66
  check "Retry-After 99999 -> 3600 (got $(poll_delta 3))" in_range "$(poll_delta 3)" 3600 3606
  check "absent -> RECHECK_INTERVAL (harness 20; got $(poll_delta 4))" in_range "$(poll_delta 4)" 20 26
  check "Retry-After 90 honoured (got $(poll_delta 5))" in_range "$(poll_delta 5)" 90 96
  check "unknown code -> detail 'suspended'" traced "lapsed|suspended"
  check "running after the real 200" wait_for 30 eval 'cf_starts_at_least 2 && state_is running'
}

case_t71_inconclusive_while_lapsed_keeps_tunnel_down() {
  WRAPPER_EXTRA="$POLL_TRACE"
  pair_running || { bad "setup pair"; return; }
  set_access subscription_required 60
  check "lapsed at recheck, tunnel down" wait_for 40 eval 'state_is lapsed && cf_none_running'
  script_token '[{"status":503,"body":{"error":"Service temporarily unavailable"},"headers":{"Retry-After":"5"}},{"status":503,"body":{"error":"Tunnel not provisioned","bound":true},"headers":{"Retry-After":"5"}}]'
  check "two 503s answered while lapsed, then lapsed again" wait_for 60 eval '[ "$(reqs token 503)" -ge 2 ] && [ "$(reqs token 402)" -ge 2 ] && state_is lapsed'
  check "tunnel never restarted on an inconclusive answer" eval '[ "$(cf_starts)" = 1 ] && cf_none_running'
  check "identity kept" identity_intact
  set_access ok
  check "then 200 -> running" wait_for 40 eval 'cf_starts_at_least 2 && state_is running'
}

case_t71r2_lapsed_429_and_network_stay_in_process() {
  WRAPPER_EXTRA="$POLL_TRACE
HTTP_MAX_TIME=2"
  pair_running || { bad "setup pair"; return; }
  set_access subscription_required 60
  check "lapsed at recheck, tunnel down" wait_for 40 eval 'state_is lapsed && cf_none_running'
  # next fetches: a 429, then a hung request (curl times out -> network failure 000), then the real 402
  script_token '[{"status":429,"body":{"error":"Too many requests"},"headers":{"Retry-After":"10"}},{"hangMs":4000}]'
  check "the 429 and the timed-out fetch were both answered while lapsed" wait_for 90 eval '[ "$(reqs token 429)" -ge 1 ] && log_has "token fetch inconclusive while suspended (other, HTTP 000)"'
  check "never exit 1 (no systemd restart loop): wrapper alive" wrapper_alive
  check "status stays lapsed, tunnel down, identity kept" eval 'state_is lapsed && cf_none_running && identity_intact'
  check "  ... and the 402 comes back after the lapsed wait" wait_for 60 eval '[ "$(reqs token 402)" -ge 2 ]'
  set_access ok
  check "then 200 -> running" wait_for 60 eval 'cf_starts_at_least 2 && state_is running'
}

# T71 round 4: while lapsed, EVERY inconclusive answer (a 503 without "bound", a 429) keeps the
# status "lapsed" and the clamped lapsed wait (here the 402's Retry-After 60), never "server busy"
# and never the 503's own Retry-After. A bound 503 (authenticated, access ok) stays distinct: it
# leaves "lapsed" for "waiting-tunnel" at its own pace, and the 200 after it is the recovery.
case_t71r4_lapsed_inconclusive_keeps_status_and_wait() {
  WRAPPER_EXTRA="$POLL_TRACE
$STATUS_TRACE"
  pair_running || { bad "setup pair"; return; }
  set_access subscription_required 60
  check "lapsed at recheck, tunnel down" wait_for 40 eval 'state_is lapsed && cf_none_running'
  local k; k="$(first_402)"
  script_token '[{"status":503,"body":{"error":"Service temporarily unavailable"},"headers":{"Retry-After":"5"}},{"status":429,"body":{"error":"Too many requests"},"headers":{"Retry-After":"5"}},{"status":503,"body":{"error":"Tunnel not provisioned","bound":true},"headers":{"Retry-After":"5"}}]'
  set_access ok
  check "generic 503, 429, bound 503, then the 200" wait_for 120 polls_at_least $(( k + 4 ))
  check "generic 503 after the lapsed wait (got $(poll_delta $(( k + 1 ))))" in_range "$(poll_delta $(( k + 1 )))" 60 66
  check "429 after the lapsed wait, not the 503's 5 s (got $(poll_delta $(( k + 2 ))))" in_range "$(poll_delta $(( k + 2 )))" 60 66
  check "bound 503 after the lapsed wait (got $(poll_delta $(( k + 3 ))))" in_range "$(poll_delta $(( k + 3 )))" 60 66
  check "never 'server busy' while lapsed" eval '! traced "waiting-tunnel|server busy -- retrying"'
  check "inconclusive answers logged as such" eval '[ "$(grep -c "token fetch inconclusive while suspended" "$T/wrapper.log")" -ge 2 ]'
  check "bound 503 -> waiting-tunnel, paced by its own Retry-After 5 (got $(poll_delta $(( k + 4 ))))" eval 'traced "waiting-tunnel|tunnel not provisioned" && in_range "$(poll_delta $(( k + 4 )))" 5 11'
  check "then 200 -> running" wait_for 60 eval 'cf_starts_at_least 2 && state_is running'
  check "identity kept" identity_intact
}

# T71 round 5: the revoke confirmation's 503s go through the common token-result handling. While
# lapsed: 401 -> confirmation answered by a generic 503 keeps "lapsed" and the lapsed wait (60 here);
# answered by a bound 503 (authenticated, access ok) ends "lapsed" -> waiting-tunnel at its Retry-After.
case_t71r5_lapsed_revoke_confirm_503() {
  WRAPPER_EXTRA="$POLL_TRACE
$STATUS_TRACE"
  pair_running || { bad "setup pair"; return; }
  set_access subscription_required 60
  check "lapsed at recheck, tunnel down" wait_for 40 eval 'state_is lapsed && cf_none_running'
  local k; k="$(first_402)"
  : > "$T/status.trace" # from here on: the lapsed episode only
  script_token '[{"status":401,"body":{"error":"Unauthorized"}},{"status":503,"body":{"error":"Service temporarily unavailable"},"headers":{"Retry-After":"5"}}]'
  check "401, confirmation 503, next fetch" wait_for 120 polls_at_least $(( k + 3 ))
  check "generic 503 at the confirmation: next fetch after the lapsed wait (got $(poll_delta $(( k + 3 ))))" in_range "$(poll_delta $(( k + 3 )))" 60 66
  check "  ... status back to lapsed after the confirmation, never waiting-tunnel / server busy" eval 'traced "revoked|verifying with server" && [ "$(tail -n1 "$T/status.trace")" = "lapsed|subscription_required" ] && ! grep -q "^waiting-tunnel|" "$T/status.trace"'
  check "identity kept, tunnel down" eval 'identity_intact && cf_none_running'
  local j; j="$(wc -l < "$T/polls")"
  check "still lapsed (402 again)" wait_for 90 eval '[ "$(reqs token 402)" -ge 2 ] && state_is lapsed'
  j="$(wc -l < "$T/polls")"
  script_token '[{"status":401,"body":{"error":"Unauthorized"}},{"status":503,"body":{"error":"Tunnel not provisioned","bound":true},"headers":{"Retry-After":"5"}}]'
  set_access ok
  check "401, bound 503 at the confirmation, next fetch" wait_for 200 polls_at_least $(( j + 3 ))
  check "bound 503 ends lapsed (authenticated)" log_has "Remote access restored by the server -- waiting for the tunnel"
  check "  ... waiting-tunnel, paced by its Retry-After 5 (got $(poll_delta $(( j + 3 ))))" eval 'traced "waiting-tunnel|tunnel not provisioned" && in_range "$(poll_delta $(( j + 3 )))" 5 11'
  check "then 200 -> running" wait_for 60 eval 'cf_starts_at_least 2 && state_is running'
  check "identity kept" identity_intact
}

# ======================================================================
# -- T73 P1: the AI token link (§4.2) ---------------------------------------
# The record is the link's target text; no file ever holds it.
AI_FILE_RE='^[1-9][0-9]* [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+ [0-9a-f]{64} [0-9a-f]{64} [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12} [0-9]+ [0-9]+$'
ai_token() { readlink -- "$T/ai/token"; }
ai_file_valid() { [ ! -e "$T/ai/token" ] && [ "$(ai_token | wc -l)" = 1 ] && ai_token | grep -Eq "$AI_FILE_RE"; }
ai_file_absent() { [ ! -e "$T/ai/token" ] && [ ! -L "$T/ai/token" ]; }
ai_field() { ai_token | cut -d' ' -f"$1"; }
no_ai_temp() { ! ls -A "$T/ai" 2>/dev/null | grep -q '^\.token\.'; }
# The tunnel side is untouched: running with the stub's tunnel token.
tunnel_ok() { cf_running && state_is running && [ "$(cf_last_token)" = "tok-$(device_id)" ]; }
jwt_sub() { node -e 'try{process.stdout.write(String(JSON.parse(Buffer.from(process.argv[1].split(".")[1],"base64url").toString()).sub))}catch(e){}' "$1"; }

case_t73_ai_token_written() {
  pair_running || { bad "setup pair"; return; }
  check "token link written on the token 200" wait_for 10 ai_file_valid
  check "aiToken's sub = this deviceId" test "$(jwt_sub "$(ai_field 2)")" = "$(device_id)"
  check "exp in (now, now+3600]" eval '[ "$(ai_field 1)" -gt "$(date +%s)" ] && [ "$(ai_field 1)" -le $(( $(date +%s) + 3600 + 600 )) ]'
  check "today's and tomorrow's route keys differ" test "$(ai_field 3)" != "$(ai_field 4)"
  check "aiOwner = the code's owner, aiPairEpoch = bind time" eval '[ "$(ai_field 5)" = "$(ctl state | node -e "let s=\"\";process.stdin.on(\"data\",d=>s+=d).on(\"end\",()=>process.stdout.write(Object.values(JSON.parse(s).bound)[0].owner))")" ]'
  check "no temp left, and no file in the AI dir at all" eval 'no_ai_temp && [ -z "$(find "$T/ai" -type f)" ]'
  check "token answers are no-store" eval 'curl -s -D - -o /dev/null -X POST "$BASE/api/devices/token" -H "Content-Type: application/json" -d "{}" | grep -qi "^cache-control: no-store"'
  # the recheck rewrites it (a new aiIat each time)
  local iat; iat="$(ai_field 7)"
  check "recheck refreshes the file" wait_for 40 eval '[ "$(ai_field 7)" != "$iat" ] && ai_file_valid'
  check "tunnel unaffected" tunnel_ok
}

case_t73_ai_mint_failure_and_invalid_fields_clear() {
  pair_running || { bad "setup pair"; return; }
  check "written" wait_for 10 ai_file_valid
  ctl ai '{"mode":"off"}' > /dev/null
  check "200 without AI fields (mint failure) -> cleared" wait_for 40 ai_file_absent
  check "tunnel unaffected, no restart" eval 'tunnel_ok && [ "$(cf_starts)" = 1 ]'
  ctl ai '{"mode":"on"}' > /dev/null
  check "valid again -> written again" wait_for 40 ai_file_valid
  local bad
  for bad in '{"aiRouteKey":"zz"}' '{"aiTokenExp":9999999999}' '{"aiOwner":"not-a-uuid"}' '{"aiToken":"a.b"}' '{"aiPairEpoch":"1"}' '{"aiIat":null}'; do
    ctl ai "{\"mode\":\"on\",\"fields\":$bad}" > /dev/null
    check "invalid $bad -> cleared" wait_for 40 ai_file_absent
    ctl ai '{"mode":"on"}' > /dev/null
    wait_for 40 ai_file_valid || bad "rewritten after $bad"
  done
  check "tunnel never restarted" eval 'tunnel_ok && [ "$(cf_starts)" = 1 ]'
  check "no AI failure logged for invalid fields (not a write failure)" eval '! log_has "AI playlists disabled"'
}

# The clock is set while the tunnel runs (time sync after a cold boot):
# one new token soon, not at the next regular recheck; the tunnel stays.
case_t73_clock_jump_fetches_once() {
  WRAPPER_EXTRA="RECHECK_INTERVAL=840; $POLL_TRACE"
  echo -7200 > "$T/woff"
  pair_running || { bad "setup pair"; return; }
  local pid; pid="$(cf_last_pid)"
  check "two hours behind: no AI token" ai_file_absent
  echo 0 > "$T/woff"
  check "forward: a new fetch" wait_for 30 polls_at_least 2
  check "after a minute at most (got $(poll_delta 2))" in_range "$(poll_delta 2)" 0 75
  check "the AI token is there" wait_for 10 ai_file_valid
  echo -7200 > "$T/woff"
  check "backward: a new fetch" wait_for 30 polls_at_least 3
  check "after a minute at most (got $(poll_delta 3))" in_range "$(poll_delta 3)" 0 75
  check "said once per jump" eval '[ "$(grep -c "system clock was set" "$T/wrapper.log")" = 2 ]'
  check "then the regular recheck again" wait_for 60 polls_at_least 4
  check "one fetch per jump (got $(poll_delta 4))" in_range "$(poll_delta 4)" 840 855
  check "the tunnel was never restarted" eval '[ "$(cf_starts)" = 1 ] && [ "$(cf_last_pid)" = "$pid" ] && tunnel_ok'
}

# A clock that is set again and again, and a server that asks to wait.
case_t73_clock_jump_never_loops() {
  WRAPPER_EXTRA="RECHECK_INTERVAL=840; $POLL_TRACE"'
eval "origw_$(declare -f wall_now)"; FLIP=0; wall_now() { origw_wall_now; FLIP=$(( 1 - FLIP )); WALL=$(( WALL + FLIP * 500 )); }'
  pair_running || { bad "setup pair"; return; }
  check "fetches go on" wait_for 60 polls_at_least 4
  check "never closer than a retry (got $(poll_delta 3))" in_range "$(poll_delta 3)" 60 855
  check "(got $(poll_delta 4))" in_range "$(poll_delta 4)" 60 855
  check "tunnel never restarted" eval '[ "$(cf_starts)" = 1 ] && tunnel_ok'
}

case_t73_ai_exp_clock_window_logged_once() {
  ctl ai '{"mode":"on","fields":{"aiTokenExp":9999999999}}' > /dev/null
  pair_running || { bad "setup pair"; return; }
  check "token loop runs, several rechecks" wait_for 40 reqs_at_least token 4 200
  check "no token file (expiry outside the device clock's window)" ai_file_absent
  check "logged exactly once across the rechecks" eval '[ "$(grep -c "ai-token-clock" "$T/wrapper.log")" = 1 ]'
  check "not an AI write failure (AI stays enabled for the run)" eval '! log_has "AI playlists disabled"'
  ctl ai '{"mode":"on"}' > /dev/null
  check "a good expiry is written again" wait_for 40 ai_file_valid
  check "tunnel unaffected" tunnel_ok
}

t73_unusable_dir() {  # <description> <prepare>
  eval "$2"
  pair_running || { bad "$1: tunnel did not start"; return; }
  check "$1: tunnel runs with its token" tunnel_ok
  check "$1: no token" ai_file_absent
  check "$1: logged once" eval '[ "$(grep -c "AI playlists disabled" "$T/wrapper.log")" = 1 ]'
  check "$1: token loop keeps running (recheck 200s)" wait_for 40 reqs_at_least token 3 200
  check "$1: still logged once, tunnel never restarted" eval '[ "$(grep -c "AI playlists disabled" "$T/wrapper.log")" = 1 ] && [ "$(cf_starts)" = 1 ] && tunnel_ok'
}

case_t73_ai_dir_absent() { t73_unusable_dir "absent" 'rm -rf "$T/ai"'; }
case_t73_ai_dir_is_a_file() { t73_unusable_dir "a file" 'rm -rf "$T/ai"; echo x > "$T/ai"'; }
case_t73_ai_dir_not_writable() {
  t73_unusable_dir "not writable" 'WRAPPER_EXTRA='"'"'perl() { cat > /dev/null; return 1; }'"'"
}
case_t73_ai_rename_fails() {
  # the rename onto "token" fails (a directory appeared there): the temp link is removed, AI off for the run
  WRAPPER_EXTRA='perl() { mkdir -p "$AI_DIR/token/x"; command perl "$@"; }'
  pair_running || { bad "tunnel did not start"; return; }
  check "tunnel runs with its token" tunnel_ok
  check "temp link removed" no_ai_temp
  check "logged once" eval '[ "$(grep -c "ai-token-write-failed -- AI playlists disabled" "$T/wrapper.log")" = 1 ]'
}

# Upgrade from a wrapper that kept the keys in an ordinary file: gone at
# start, before (and without) any answer from the server.
case_t73_ai_old_file_removed_at_start() {
  pair_running || { bad "setup pair"; return; }
  stop_wrapper
  printf '1 a.b.c %064d %064d 00000000-0000-4000-8000-000000000000 1 1\n' 0 0 | tee "$T/ai/token" > "$T/ai/.token.Ab12Cd"
  WRAPPER_EXTRA='get_signed_challenge() { HTTP_CODE=000; return 1; }'
  start_wrapper
  check "old token file and old temp file removed, no server answer" wait_for 20 eval 'log_has "challenge unavailable" && ai_file_absent && no_ai_temp'
}

# The purge also runs on a paired start, which never polls for a code.
case_t73_old_pairing_files_removed_when_paired() {
  pair_running || { bad "setup pair"; return; }
  stop_wrapper
  echo old > "$T/pair/code"; echo old > "$T/pair/.code.12.abcdef"
  start_wrapper
  check "running, both files gone" wait_for 30 eval 'state_is running && ai_file_valid && [ -z "$(ls -A "$T/pair")" ]'
}

case_t73_unremovable_secret_file_disables_ai() {
  mkdir -p "$T/pair/.code.12.abcdef/x"
  pair_running || { bad "tunnel did not start"; return; }
  check "logged once, nothing published, tunnel runs" eval '[ "$(grep -c "secret-files-not-removed -- AI playlists disabled" "$T/wrapper.log")" = 1 ] && ai_file_absent && tunnel_ok'
}

case_t73_ai_exit_trap_before_first_fetch() {
  WRAPPER_EXTRA='eval "origf_$(declare -f fetch_token)"; fetch_token() { [ -s "$T/trap.at.fetch" ] || trap -p EXIT > "$T/trap.at.fetch"; origf_fetch_token; }'
  pair_running || { bad "setup pair"; return; }
  check "EXIT trap (ai_clear) installed before the first token fetch" grep -q "ai_clear" "$T/trap.at.fetch"
  check "written" wait_for 10 ai_file_valid
  stop_wrapper
  check "TERM -> exit 0" test "$WRAPPER_RC" = 0
  check "EXIT removed the token file" ai_file_absent
}

case_t73_ai_clear_paths() {
  WRAPPER_EXTRA="$D1_TRACE"
  pair_running || { bad "setup pair"; return; }
  check "written" wait_for 10 ai_file_valid
  # 402 lapsed
  set_access subscription_required 60
  check "402 -> cleared, identity kept" wait_for 40 eval 'ai_file_absent && state_is lapsed && identity_intact'
  set_access ok
  check "200 again -> written" wait_for 80 eval 'ai_file_valid && state_is running'
  # the first revoke 401 clears at once (before the confirmation)
  ctl revoke "{\"deviceId\":\"$(device_id)\"}" > /dev/null
  check "first 401 -> cleared while confirming" wait_for 40 eval 'traced "revoked|verifying with server" && ai_file_absent'
  check "confirmed -> idle, still none" wait_for 40 eval 'state_is idle && ai_file_absent && identity_cleared'
  # entering idle clears a planted file
  echo "planted" > "$T/ai/token"
  stop_wrapper
  echo "planted" > "$T/ai/token"
  start_wrapper
  check "idle start (claim gate) -> cleared" wait_for 20 eval 'state_is idle && ai_file_absent'
}

case_t73_ai_origin_change_clears() {
  pair_running || { bad "setup pair"; return; }
  check "written" wait_for 10 ai_file_valid
  stop_wrapper
  printf '1 a.b.c %064d %064d 00000000-0000-4000-8000-000000000000 1 1\n' 0 0 > "$T/ai/token"
  echo "https://other.example" > "$T/conf/api-base"
  start_wrapper
  check "origin change -> cleared (identity reset, idle)" wait_for 20 eval 'ai_file_absent && state_is idle'
}

ALL_CASES=(
  fresh_pair
  recheck_refreshes_name
  recheck_503_keeps_tunnel
  child_exit_restarts_service
  sigterm_stops_tunnel
  pre_t72_never_fetched_401_confirm_idle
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
  t59_revoke_discards_waiting_code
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
  json_parse_unit
  json_parse_matches_node
  r4_inflight_persisted_before_dispatch
  r4_429_only_then_restart
  r4_stop_mid_claim_is_ambiguous
  r4_ambiguity_through_expiry_and_reentry
  r4_unambiguous_expiry_then_reentry
  r4_403_409_code_invalid_not_terminal_after_ambiguity
  r4_auth_failed_retryable_before_ambiguity
  r4_strict_json_terminal_only_when_valid
  r4_malformed_token_200
  r4_clock_behind_then_sync_then_reboot
  r4_bounded_decimals
  r4_device_id_write_fails
  r4_failed_fsync_at_pending_begin
  r4_failed_fsync_has_fetched
  r6_n6_claim_200_token_401_confirm_idle
  r6_n6_bound_503_revoke_confirm_idle
  r6_n6_401_before_claim_success_never_clears
  r4_retry_after_honoured
  r4_provisioning_rate_limited
  r4_c4_fault_keeps_identity
  r4_api_base_flip_with_pending_claim
  r4_api_base_flip_paired_device
  r4_contract_invariants
  r5_claim_200_html_expires_pairable
  r5_claim_200_wrong_shape_retried
  r5_nul_body_not_terminal
  r5_nul_body_before_ambiguity
  r5_oversized_body_inconclusive
  r5_retry_after_supervise
  r5_retry_after_revoke_confirmation
  r5_finalise_until_durable
  r5_stale_marker_recovers_record
  r5_marker_matching_record_finishes
  r5_final_record_no_network
  r5_legacy_marker_bound
  r5_marker_for_other_id_resets
  r5_origin_flip_discards_queued_code
  r5_upgrade_legacy_matches
  r5_upgrade_legacy_differs_or_missing
  r5_take_code_normalisation
  r5_stub_delayed_claim_bound_to_issuance
  r5_stub_expiry_in_burn
  r5_stub_reread_requires_binding
  r5_stub_batch_fault
  r6_v1_transcript_bytes
  r6_v1_wrapper_pairs
  r6_v1_rejections
  r6_v1_relay_preview_to_prod
  r6_tombstone_reentered_expired_code
  r6_unverified_owner_terminal
  r7_legacy_migration_interrupted
  r7_drop_tag_checked
  t59_drop_file_never_read
  r7_first_start_untagged_queued_code
  r7_publisher_rename_after_origin_reset
  r7_origin_mismatch_on_claim
  r7_origin_mismatch_on_token_never_clears
  r7_origin_absent_pre_round4_server
  r7_origin_match_signs
  r8_status_names_active_origin
  r8_revoke_confirmation_mismatch_stays_revoked
  r8_store_recorded_at_claim
  r8_store_mismatch_never_clears
  r8_store_absent_pre_round5_server
  r8_legacy_identity_adopts_store
  r9_store_echo_sent
  r9_split_routing_token_never_401
  r9_final_record_pins_store
  r9_store_unknown_logged_once
  r9_stub_store_echo
  r10_stub_non_object_bodies
  backward_clock_step_ignored
  argv_has_no_secrets
  confirm_200_without_epoch_keeps_baseline
  term_during_launch_deferred
  binary_reverified_before_launch
  download_failure_cleans_temp
  logs_carry_no_bodies
  t59_needs_volumio_4
  arch_table
  arch_unknown_fails_closed
  arch_existing_good_binary_kept
  arch_pins_match_release_digests
  t71_lapsed_first_fetch
  t71_lapsed_recheck_stops_tunnel
  t71_lapsed_confirm_revoke_not_cleared
  t71_402_without_flag_is_other
  t71_lapsed_retry_after_clamped
  t71_inconclusive_while_lapsed_keeps_tunnel_down
  t71r2_lapsed_429_and_network_stay_in_process
  t71r4_lapsed_inconclusive_keeps_status_and_wait
  t71r5_lapsed_revoke_confirm_503
  t73_ai_token_written
  t73_ai_mint_failure_and_invalid_fields_clear
  t73_ai_dir_absent
  t73_ai_dir_is_a_file
  t73_ai_dir_not_writable
  t73_ai_rename_fails
  t73_ai_old_file_removed_at_start
  t73_old_pairing_files_removed_when_paired
  t73_unremovable_secret_file_disables_ai
  t73_ai_exit_trap_before_first_fetch
  t73_ai_clear_paths
  t73_ai_origin_change_clears
  t73_clock_jump_fetches_once
  t73_clock_jump_never_loops
  t73_ai_exp_clock_window_logged_once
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
