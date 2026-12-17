#!/bin/bash
# LitGUI tunnel launcher -- runs as litgui-tunnel, NEVER root.
# Root-owned at /usr/local/sbin: pinned version+sha256 tamper-proof.
#
# Lifecycle (ratified): binary-ensure -> register (idempotent) ->
# CLAIM GATE (idle-poll for pairing code; broker collapsed into this
# wrapper -- claim is signed HERE, in service context; volumio only
# drops the code file) -> token loop -> exec cloudflared.
#
# Revoke semantics (ratified): 401 is the kill-switch ONLY after the
# first successful token fetch (has-fetched flag). Pre-first-fetch
# 401 = log + slow retry, never exit. 503 = backoff retry always.
#
# Structure (T72): every phase is a function and main() runs them.
# main() only runs when this file is EXECUTED; sourcing it (the
# tests/plugin harness) defines the functions without running anything.
set -euo pipefail

STATE_DIR="/var/lib/litgui-tunnel"
PAIR_DIR="/var/lib/litgui-pair"
RUN_DIR="/run/litgui-tunnel"
BIN_DIR="$STATE_DIR/bin"
CF_BIN="$BIN_DIR/cloudflared"
CF_VERSION="2026.6.1"
CF_SHA256="59816ce9b16db71f5bc2a86d59b3632a96c8c3ee934bde2bc8641ee83a6070eb"
CF_URL="https://github.com/cloudflare/cloudflared/releases/download/${CF_VERSION}/cloudflared-linux-arm64"
API_BASE_FILE="$STATE_DIR/api-base"
DEVICE_ID_FILE="$STATE_DIR/device-id"
KEY_FILE="$STATE_DIR/device.key"
CLAIMED_FLAG="$STATE_DIR/claimed"
FETCHED_FLAG="$STATE_DIR/has-fetched"
# T72 R-a: recheck every 14 min so "remote sessions end within 15
# minutes" holds including HTTP + stop time; an inconclusive recheck
# retries after RECHECK_RETRY instead of a full interval.
RECHECK_INTERVAL=840
RECHECK_RETRY=60
# Every API call is bounded: a hung request must never stall the loop
# (two calls <= 40 s, well inside the 120 s challenge TTL).
HTTP_CONNECT_TIMEOUT=10
HTTP_MAX_TIME=20
# cloudflared drains in-flight requests for this long after SIGTERM
# (its default is 30 s); the wrapper SIGKILLs after CF_STOP_TIMEOUT.
CF_GRACE_PERIOD="5s"
CF_STOP_TIMEOUT=10
API_BASE=""
DEVICE_ID=""
# DEVICE_NAME holds the name as JSON string CONTENT (escapes kept, as
# extracted by json_str_field) -- written into status.json verbatim.
DEVICE_NAME=""
TUNNEL_TOKEN=""
CF_PID=""
# Last connEpoch seen in a token 200 (in memory only: a fresh process
# starts a fresh cloudflared, so its first 200 is the baseline).
CONN_EPOCH=""
NEW_EPOCH=""
TOKEN_RESULT=""

log() { echo "[litgui-tunnel] $*"; }

UUID_RE='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'

# T72 L-6: escape a raw shell string as JSON string content. C0
# controls other than tab/LF/CR are dropped; \ " LF CR TAB escaped.
json_escape() {
  local s
  s="$(printf '%s' "$1" | tr -d '\000-\010\013\014\016-\037')"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  s="${s//$'\r'/\\r}"
  s="${s//$'\t'/\\t}"
  printf '%s' "$s"
}

# Status for volumio's /api/cloud (world-readable tmpfs; reset on
# service stop -- correct runtime semantics). Never fatal.
# T72 L-6: every field is valid JSON (state/detail escaped, deviceId
# only if it is a UUID, name already JSON content), and the file is
# replaced atomically (tmp + mv) so /api/cloud never reads a partial.
status_write() {
  local id="" tmp="$RUN_DIR/.status.json.$$"
  [[ "$DEVICE_ID" =~ $UUID_RE ]] && id="$DEVICE_ID"
  {
    printf '{"state":"%s","detail":"%s","deviceId":"%s","name":"%s"}\n' \
      "$(json_escape "$1")" "$(json_escape "${2:-}")" "$id" "${DEVICE_NAME:-}" \
      > "$tmp" && mv -f "$tmp" "$RUN_DIR/status.json"
  } 2>/dev/null || rm -f "$tmp" 2>/dev/null || true
}

verify() { echo "${CF_SHA256}  ${1}" | sha256sum -c --status; }

b64url_decode() {
  local s="$1"
  case $(( ${#s} % 4 )) in
    2) s="${s}==" ;;
    3) s="${s}=" ;;
  esac
  printf '%s' "$s" | basenc -d --base64url
}

# Quoted field with no escapes possible (UUID, base64url): spaces
# stripped, first quote ends the value.
json_field() { tr -d ' \n' | sed -n "s/.*\"$1\":\"\([^\"]*\)\".*/\1/p"; }

# T72 L-6: escape-aware string field (device names). Returns the JSON
# string CONTENT (escapes kept, e.g. Living \"Room\"), so it can be
# written back into JSON verbatim -- lossless, no decoding in bash. An
# escaped quote never ends the match, and a key inside a value is always
# preceded by a backslash, so only the real top-level key matches.
# Anything that is not valid JSON string content yields "": after
# removing the escapes JSON defines, no quote, backslash or control
# byte may remain. Byte-wise (LC_ALL=C) so UTF-8 names pass in any
# service locale.
json_str_field() {
  local v rest
  v="$(tr -d '\n' | LC_ALL=C sed -n "s/.*\"$1\":\"\(\([^\"\\\\]\|\\\\.\)*\)\".*/\1/p")"
  rest="$(printf '%s' "$v" | LC_ALL=C sed 's/\\\(["\\/bfnrt]\|u[0-9a-fA-F]\{4\}\)//g')"
  case "$rest" in *[\"\\]*) v="" ;; esac
  [ -z "$(printf '%s' "$rest" | LC_ALL=C tr -cd '\001-\037')" ] || v=""
  printf '%s' "$v"
}

# T72 R-a: non-negative JSON integer field (connEpoch). Digits followed
# by , or } only -- a string, negative, float or exponent reads as
# absent (""). Compared as a string, so size never overflows.
json_int_field() {
  tr -d ' \n\r\t' | LC_ALL=C sed -n "s/.*\"$1\":\([0-9]\{1,\}\)[,}].*/\1/p"
}

# Direct-call POST helper (NOT via $() -- subshell strands globals).
# Sets HTTP_CODE + HTTP_BODY; 000 = network failure or timeout.
api_post() {
  local resp
  resp="$(curl -sS --connect-timeout "$HTTP_CONNECT_TIMEOUT" --max-time "$HTTP_MAX_TIME" \
    -w $'\n%{http_code}' -X POST "$API_BASE$1" \
    -H 'Content-Type: application/json' -d "$2")" \
    || { HTTP_CODE=000; HTTP_BODY=""; return 0; }
  HTTP_CODE="${resp##*$'\n'}"
  HTTP_BODY="${resp%$'\n'*}"
}

# Fresh single-use challenge (120s TTL) -> Ed25519 raw sig over the
# DECODED bytes -> b64url no-pad. Sets CHALLENGE + SIGNATURE.
get_signed_challenge() {
  api_post /api/devices/challenge "{\"deviceId\":\"$DEVICE_ID\"}"
  [ "$HTTP_CODE" = "200" ] || return 1
  CHALLENGE="$(printf '%s' "$HTTP_BODY" | json_field challenge)"
  [ -n "$CHALLENGE" ] || return 1
  local chbin sigbin
  chbin="$(mktemp)"; sigbin="$(mktemp)"
  b64url_decode "$CHALLENGE" > "$chbin"
  openssl pkeyutl -sign -inkey "$KEY_FILE" -rawin -in "$chbin" -out "$sigbin"
  SIGNATURE="$(basenc --base64url < "$sigbin" | tr -d '=' | tr -d '\n')"
  rm -f "$chbin" "$sigbin"
}

# -- 1. Ensure pinned cloudflared --------------------------------
ensure_cloudflared() {
  mkdir -p "$BIN_DIR"
  if [ -x "$CF_BIN" ] && verify "$CF_BIN"; then
    return 0
  fi
  if [ -e "$CF_BIN" ]; then
    log "cloudflared present but FAILS pin verification -- replacing"
    rm -f "$CF_BIN"
  fi
  log "Downloading cloudflared ${CF_VERSION}..."
  local tmp="$BIN_DIR/.cf-download.$$"
  curl -fsSL "$CF_URL" -o "$tmp"
  if ! verify "$tmp"; then
    rm -f "$tmp"
    log "ERROR: downloaded binary fails sha256 pin -- refusing to run"
    exit 1
  fi
  chmod 0755 "$tmp"
  mv -f "$tmp" "$CF_BIN"
  log "cloudflared ${CF_VERSION} installed (pin verified)"
}

load_api_base() {
  [ -f "$API_BASE_FILE" ] || { log "ERROR: api-base missing -- reinstall plugin"; exit 1; }
  API_BASE="$(head -n1 "$API_BASE_FILE" | tr -d '[:space:]')"
}

# -- 2. Register device identity (idempotent) --------------------
ensure_identity() {
  if [ -s "$DEVICE_ID_FILE" ]; then
    DEVICE_ID="$(head -n1 "$DEVICE_ID_FILE" | tr -d '[:space:]')"
    log "Device identity: $DEVICE_ID"
    return 0
  fi
  log "Registering device with $API_BASE ..."
  local pub
  pub="$(openssl pkey -in "$KEY_FILE" -pubout -outform DER | tail -c 32 | basenc --base64url | tr -d '=')"
  api_post /api/devices/register "{\"publicKey\":\"$pub\"}"
  if [ "$HTTP_CODE" != "200" ]; then
    log "ERROR: register failed (HTTP $HTTP_CODE): $HTTP_BODY"
    exit 1
  fi
  DEVICE_ID="$(printf '%s' "$HTTP_BODY" | json_field deviceId)"
  if [ -z "$DEVICE_ID" ]; then
    log "ERROR: register returned no deviceId: $HTTP_BODY"
    exit 1
  fi
  printf '%s\n' "$DEVICE_ID" > "$DEVICE_ID_FILE"
  chmod 0644 "$DEVICE_ID_FILE"
  log "Device registered: $DEVICE_ID"
}

# -- 3. Claim gate (pre-pair idle; no token polling) --------------
# Unclaimed devices get uniform 401 from token (anti-enumeration, by
# design) -- so we NEVER poll token pre-claim. Idle on the code file
# volumio drops (local stat only, zero network). Claim failures back
# off (doubling, 60s cap) so a code-spamming volumio can't make this
# wrapper hammer the API.
claim_gate() {
  [ -f "$CLAIMED_FLAG" ] && return 0
  log "Not claimed -- waiting for pairing code at $PAIR_DIR/code"
  status_write idle "waiting for pairing code"
  local backoff=5 code
  while [ ! -f "$CLAIMED_FLAG" ]; do
    if [ -f "$PAIR_DIR/code" ]; then
      code="$(head -c 32 "$PAIR_DIR/code" | tr -cd 'A-Za-z0-9' | tr 'a-z' 'A-Z')"
      rm -f "$PAIR_DIR/code"
      status_write claiming "code received"
      if [ -n "$code" ] && get_signed_challenge; then
        api_post /api/devices/claim \
          "{\"code\":\"$code\",\"deviceId\":\"$DEVICE_ID\",\"challenge\":\"$CHALLENGE\",\"signature\":\"$SIGNATURE\"}"
        if [ "$HTTP_CODE" = "200" ]; then
          touch "$CLAIMED_FLAG"
          log "Claim succeeded -- device paired"
          break
        fi
        log "Claim failed (HTTP $HTTP_CODE): $HTTP_BODY"
        status_write error "claim failed HTTP $HTTP_CODE"
      else
        log "Claim prep failed (bad code or challenge unavailable)"
        status_write error "claim prep failed"
      fi
      sleep "$backoff"
      backoff=$(( backoff * 2 )); if [ "$backoff" -gt 60 ]; then backoff=60; fi
    else
      sleep 5
    fi
  done
}

# -- 4. Token fetch (challenge-response) --------------------------
# ONE handler classifies every token response -- the initial fetch,
# every recheck and (T72 D-1) the revoke confirmation -- into
# TOKEN_RESULT; callers act on the word:
#   ok          200 with a tunnelToken: TUNNEL_TOKEN, DEVICE_NAME and
#               NEW_EPOCH (connEpoch, "" if absent) are set
#   malformed   200 without a tunnelToken
#   revoked     401 after the first successful fetch (kill-switch, T60)
#   unauth      401 before the first successful fetch (never a
#               kill-switch, T60)
#   retry       503: authed but tunnel not provisioned, or the API's
#               fail-closed limiter -- always retry
#   nochallenge challenge request failed (network/limiter/5xx)
#   other       anything else (network 000, other 4xx/5xx)
# T71 HOOK (B-1): the distinct lapsed/over-cap token status becomes ONE
# new arm in handle_token_response (TOKEN_RESULT=lapsed) plus its action
# in acquire_token/supervise: stop the tunnel, KEEP identity, keep
# polling, resume on the next ok. It must never map to "revoked": only
# the confirmed revoke 401 may clear identity (T58b D-1 ruling).
handle_token_response() {
  NEW_EPOCH=""
  case "$HTTP_CODE" in
    200)
      local tok
      tok="$(printf '%s' "$HTTP_BODY" | json_field tunnelToken)"
      if [ -z "$tok" ]; then
        TOKEN_RESULT=malformed
        return 0
      fi
      TUNNEL_TOKEN="$tok"
      DEVICE_NAME="$(printf '%s' "$HTTP_BODY" | json_str_field name)"
      NEW_EPOCH="$(printf '%s' "$HTTP_BODY" | json_int_field connEpoch)"
      TOKEN_RESULT=ok
      ;;
    401)
      if [ -f "$FETCHED_FLAG" ]; then TOKEN_RESULT=revoked; else TOKEN_RESULT=unauth; fi
      ;;
    503) TOKEN_RESULT=retry ;;
    *)   TOKEN_RESULT=other ;;
  esac
}

# Fresh challenge -> signed token request -> handle_token_response.
fetch_token() {
  if ! get_signed_challenge; then
    TOKEN_RESULT=nochallenge
    return 0
  fi
  api_post /api/devices/token \
    "{\"deviceId\":\"$DEVICE_ID\",\"challenge\":\"$CHALLENGE\",\"signature\":\"$SIGNATURE\"}"
  handle_token_response
}

# T72 R-a: record a token 200's connEpoch. Returns 0 only when the
# value CHANGED from a remembered one (restart due). Absent = no action;
# the first value seen is the baseline. Opaque: inequality only.
conn_epoch_changed() {
  local e="$1"
  [ -n "$e" ] || return 1
  if [ -z "$CONN_EPOCH" ]; then
    CONN_EPOCH="$e"
    return 1
  fi
  [ "$e" != "$CONN_EPOCH" ] || return 1
  CONN_EPOCH="$e"
  return 0
}

#   ok              -> tunnel token held, baseline epoch recorded
#   malformed/other -> exit 1 (systemd restarts)
#   revoked         -> kill-switch: exit 0 (no systemd restart)
#   unauth          -> log + slow retry (should not occur under the
#                      claim gate; never exit on it)
#   retry/nochallenge -> backoff
acquire_token() {
  status_write waiting-tunnel "claimed; fetching token"
  local backoff=5
  while :; do
    fetch_token
    case "$TOKEN_RESULT" in
      ok)
        touch "$FETCHED_FLAG"
        conn_epoch_changed "$NEW_EPOCH" || true
        return 0
        ;;
      revoked)
        log "Device REVOKED by server (401) -- stopping. Re-pair to restore."
        status_write revoked "server kill-switch"
        exit 0
        ;;
      unauth)
        log "401 before first fetch (unexpected under claim gate) -- slow retry"
        status_write error "401 pre-first-fetch"
        sleep 60
        ;;
      retry)
        log "Authenticated; tunnel not provisioned yet. Retrying in ${backoff}s"
        status_write waiting-tunnel "tunnel not provisioned"
        sleep "$backoff"
        backoff=$(( backoff * 2 )); if [ "$backoff" -gt 60 ]; then backoff=60; fi
        ;;
      nochallenge)
        log "challenge unavailable (HTTP $HTTP_CODE), retrying in ${backoff}s"
        sleep "$backoff"
        backoff=$(( backoff * 2 )); if [ "$backoff" -gt 60 ]; then backoff=60; fi
        ;;
      *)
        log "ERROR: token fetch failed (HTTP $HTTP_CODE): $HTTP_BODY"
        exit 1
        ;;
    esac
  done
}

# -- cloudflared child control -------------------------------------
# T58b M-1: token via env (TUNNEL_TOKEN), never argv -- /proc/<pid>/cmdline
# is world-readable; /proc/<pid>/environ is owner-only.
start_tunnel() {
  TUNNEL_TOKEN="$TUNNEL_TOKEN" TUNNEL_GRACE_PERIOD="$CF_GRACE_PERIOD" "$CF_BIN" tunnel run &
  CF_PID=$!
}

# SIGTERM (cloudflared drains for CF_GRACE_PERIOD), SIGKILL after
# CF_STOP_TIMEOUT, then reap. || true guards: under set -e a kill/wait
# on an already-exited child (wait returns e.g. 143) must not abort the
# caller before its status_write/exit.
stop_tunnel() {
  [ -n "$CF_PID" ] || return 0
  kill -TERM "$CF_PID" 2>/dev/null || true
  local i
  for (( i=0; i<CF_STOP_TIMEOUT; i++ )); do
    kill -0 "$CF_PID" 2>/dev/null || break
    sleep 1
  done
  kill -KILL "$CF_PID" 2>/dev/null || true
  wait "$CF_PID" 2>/dev/null || true
  CF_PID=""
}

# T72 R-a: the old connector is fully stopped (its sockets severed)
# before the new one starts -- never two at once. CF_PID changes only
# after the old child is reaped; the liveness loop then tracks the new
# one. Single loop, no concurrency: no token fetch can be in flight.
restart_tunnel() {
  stop_tunnel
  start_tunnel
}

# -- 5. Run the tunnel (supervised) -------------------------------
# T57: cloudflared runs as a CHILD, not exec'd -- the wrapper stays
# alive to re-verify with the cloud on a fixed deadline (each poll is
# scheduled RECHECK_INTERVAL after the previous poll STARTED, so HTTP
# time never drifts the cadence):
#   ok             -> still authorized; refresh name in status.json
#                     (renames propagate at this cadence); a changed
#                     connEpoch (T72 R-a) restarts cloudflared with
#                     THIS response's token, dropping sockets opened
#                     under a revoked/expired session
#   revoked        -> kill cloudflared, status revoked, exit 0
#   anything else  -> cloud-side trouble; NEVER sever a healthy tunnel;
#                     next poll after RECHECK_RETRY
# If cloudflared exits on its own (e.g. tunnel deleted server-side),
# the wrapper exits 1 -> systemd restarts -> full re-auth loop, which
# lands in revoked/exit-0 if the device is gone (self-healing, no
# death-loop).
supervise() {
  log "Token acquired -- starting cloudflared (supervised)"
  status_write running "tunnel starting"
  start_tunnel
  # Expanded at signal time, so it always stops the CURRENT child.
  trap 'stop_tunnel; exit 0' TERM INT
  local poll_start next=$(( SECONDS + RECHECK_INTERVAL ))
  while :; do
    while [ "$SECONDS" -lt "$next" ]; do
      sleep 5
      if ! kill -0 "$CF_PID" 2>/dev/null; then
        log "cloudflared exited -- restarting service for full re-auth"
        status_write error "tunnel process exited"
        exit 1
      fi
    done
    poll_start=$SECONDS
    next=$(( poll_start + RECHECK_INTERVAL ))
    fetch_token
    case "$TOKEN_RESULT" in
      ok)
        if conn_epoch_changed "$NEW_EPOCH"; then
          log "connEpoch changed -> $CONN_EPOCH: restarting cloudflared (session revoked)"
          status_write running "restarting tunnel (session ended)"
          restart_tunnel
        fi
        status_write running "tunnel healthy"
        ;;
      revoked)
        log "Device REVOKED by server (401) -- stopping tunnel. Re-pair to restore."
        stop_tunnel
        status_write revoked "server kill-switch"
        exit 0
        ;;
      *)
        log "recheck inconclusive ($TOKEN_RESULT, HTTP $HTTP_CODE) -- tunnel stays up, retry in ${RECHECK_RETRY}s"
        next=$(( poll_start + RECHECK_RETRY ))
        ;;
    esac
  done
}

main() {
  ensure_cloudflared
  load_api_base
  ensure_identity
  claim_gate
  acquire_token
  supervise
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
