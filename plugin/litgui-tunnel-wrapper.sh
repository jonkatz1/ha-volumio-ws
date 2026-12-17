#!/bin/bash
# LitGUI tunnel launcher -- runs as litgui-tunnel, NEVER root.
# Root-owned at /usr/local/sbin: pinned version+sha256 tamper-proof.
#
# Lifecycle (ratified; T72 D-1): binary-ensure -> CLAIM GATE (idle-poll
# for a pairing code; zero network while idle; broker collapsed into
# this wrapper -- claim is signed HERE, in service context; volumio only
# drops the code file; each claim attempt first re-registers the SAME
# install-time public key and gets a fresh server-minted deviceId) ->
# token loop -> supervised cloudflared -> (confirmed revoke) -> idle.
#
# Revoke semantics (ratified): 401 is the kill-switch ONLY after the
# first successful token fetch (has-fetched flag). Pre-first-fetch
# 401 = log + slow retry, never clears anything. 503 = retry always.
# T72 D-1: the first revoke 401 kills the tunnel and KEEPS identity;
# after REVOKE_CONFIRM_DELAY a second 401 on a fresh challenge clears
# identity and returns to idle; 200 or 503 resumes; anything else
# retries and never clears.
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
# cloudflared pin (T72): ONE release, a sha256 per architecture asset
# (cf_select_asset). Updating the pin = new version + every sha256 from
# the release's asset digests.
CF_VERSION="2026.6.1"
CF_ASSET=""
CF_SHA256=""
CF_URL=""
# T72: root-owned config dir (the state dir is service-writable, so a
# file there can't be root-trusted). Written only by install.sh.
API_BASE_FILE="/etc/litgui-tunnel/api-base"
DEVICE_ID_FILE="$STATE_DIR/device-id"
KEY_FILE="$STATE_DIR/device.key"
CLAIMED_FLAG="$STATE_DIR/claimed"
FETCHED_FLAG="$STATE_DIR/has-fetched"
# T72: the claim in progress for the current code: deviceId, code,
# absolute deadline (boot id + uptime, plus a wall-clock fallback for a
# reboot) and whether an attempt's outcome was ever unknown. It exists
# from the code's registration until a TERMINAL claim result; while it
# exists the deviceId is never abandoned (claims are retried for the
# same id + code; idempotent server-side, contract C1).
CLAIM_PENDING_FILE="$STATE_DIR/claim-pending"
# After a pending claim hit its deadline without a terminal result:
# deviceId + code. Re-entering THAT code reuses the deviceId, so a claim
# that did commit still resolves (C1).
CLAIM_EXPIRED_FILE="$STATE_DIR/claim-expired"
BOOT_ID_FILE="/proc/sys/kernel/random/boot_id"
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
# T72 D-1: wait before re-checking a revoke 401 (a short server-side
# 401 blip must not wipe identities); inconclusive re-checks retry at
# the same pace.
REVOKE_CONFIRM_DELAY=60
# Pairing codes live 15 min server-side: a claim is retried at most this
# long after its code arrived, then the device returns to a pairable
# error.
PAIR_CODE_TTL=900
PUBLIC_KEY=""
# Set by acquire_token/supervise for main(): "claim" after a confirmed
# revoke cleared identity, "token" to re-enter the token loop.
LOOP_NEXT=""
IDLE_DETAIL=""
CONFIRM_RESULT=""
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
# 1 when a token 503 carries a top-level "bound": true (authenticated:
# key bound, tunnel not provisioned yet -- contract C3).
TOKEN_BOUND=""
# Pending claim (see CLAIM_PENDING_FILE); PENDING_ID empty = none.
PENDING_ID=""
PENDING_CODE=""
PENDING_DEADLINE=0
PENDING_AMBIG=0
CLAIM_OUTCOME=""
# Absolute monotonic deadline that caps every API call (0 = none).
HTTP_DEADLINE=0
WALL=0
BOOT=""
# TERM during a launch is deferred until CF_PID is captured.
LAUNCHING=0
STOP_REQUESTED=0
NOW=0

log() { echo "[litgui-tunnel] $*"; }

# T72: monotonic seconds (/proc/uptime) into NOW -- never wall time or
# bash SECONDS, which follow clock steps. Builtin read: no fork.
mono_now() {
  local up rest
  read -r up rest < /proc/uptime
  NOW="${up%.*}"
}

# Sleep until monotonic time $1 (re-checked every <= 5 s).
sleep_until() {
  local left
  while mono_now; [ "$NOW" -lt "$1" ]; do
    left=$(( $1 - NOW ))
    if [ "$left" -gt 5 ]; then left=5; fi
    sleep "$left"
  done
}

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

# Pick the cloudflared asset + sha256 for this machine (uname -m = the
# kernel's arch; cloudflared is a static Go binary, so a 64-bit kernel
# runs the arm64 build even under a 32-bit userland). Covers the
# declared armhf + amd64 and arm64; armv6 (Pi Zero/1, armhf userland)
# takes the GOARM=5 "arm" build because "armhf" is GOARM=7. Anything
# else returns 1: fail closed, never guess a binary.
cf_select_asset() {
  case "$(uname -m)" in
    aarch64|arm64)
      CF_ASSET="cloudflared-linux-arm64"
      CF_SHA256="59816ce9b16db71f5bc2a86d59b3632a96c8c3ee934bde2bc8641ee83a6070eb" ;;
    x86_64|amd64)
      CF_ASSET="cloudflared-linux-amd64"
      CF_SHA256="5861a10a438fe8ddcfebb3b830f83966cbf193edafce0fe2eeb198fbae1f7a22" ;;
    armv7l|armv8l)
      CF_ASSET="cloudflared-linux-armhf"
      CF_SHA256="c742494eb1f90f6d43bbb07ef660e565e0baae15e49e4041626ac4d413d39072" ;;
    armv6l)
      CF_ASSET="cloudflared-linux-arm"
      CF_SHA256="c07674eb6e13172d031e3ddc55c8817ed2a36ce00b0d42693e178c4317f9c1b8" ;;
    *)
      return 1 ;;
  esac
  CF_URL="https://github.com/cloudflare/cloudflared/releases/download/${CF_VERSION}/${CF_ASSET}"
}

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

# T72: raw value of a UNIQUE top-level key of a JSON object on stdin
# (strings keep their quotes; nested values are returned whole). Prints
# nothing if the body isn't a single object, the key is absent, or it
# occurs more than once at top level. Used where a field's meaning is
# security-relevant ("bound", "error"), so a nested or duplicated key,
# or a key inside a string value, can never count.
json_top() {
  LC_ALL=C awk -v want="$1" '
    BEGIN { RS = "\001" }
    {
      s = $0; n = length(s); depth = 0; instr = 0; esc = 0
      expect = "key"; key = ""; vstart = 0; count = 0; val = ""; closed = 0; started = 0
      for (i = 1; i <= n; i++) {
        c = substr(s, i, 1)
        if (instr) {
          if (esc) esc = 0
          else if (c == "\\") esc = 1
          else if (c == "\"") {
            instr = 0
            if (depth == 1 && expect == "key") key = substr(s, sstart + 1, i - sstart - 1)
          }
          continue
        }
        if (!started) {
          if (c ~ /[ \t\r\n]/) continue
          if (c != "{") exit
          started = 1; depth = 1; continue
        }
        if (closed) { if (c !~ /[ \t\r\n]/) exit; continue }
        if (c == "\"") {
          instr = 1; sstart = i
          if (depth == 1 && expect == "val" && key == want && !vstart) vstart = i
          continue
        }
        if (c == "{" || c == "[") {
          if (depth == 1 && expect == "val" && key == want && !vstart) vstart = i
          depth++; continue
        }
        if (c == "}" || c == "]") {
          depth--
          if (depth == 0) {
            if (expect == "val" && key == want && vstart) { count++; val = substr(s, vstart, i - vstart) }
            closed = 1
          }
          continue
        }
        if (depth == 1) {
          if (c == ":") { expect = "val"; vstart = 0; continue }
          if (c == ",") {
            if (key == want && vstart) { count++; val = substr(s, vstart, i - vstart) }
            expect = "key"; key = ""; vstart = 0; continue
          }
          if (expect == "val" && key == want && !vstart && c !~ /[ \t\r\n]/) vstart = i
        }
      }
      if (closed && count == 1) { sub(/[ \t\r\n]+$/, "", val); printf "%s", val }
    }'
}

# T72: durable flag/record write (survives power loss before the next
# request): create, then fsync the file and its directory.
durable_touch() {
  : > "$1"
  sync "$1" "$(dirname "$1")" 2>/dev/null || sync
}

# Wall-clock seconds into WALL; boot id into BOOT ("" if unknown).
wall_now() { WALL="$(date +%s)"; }
boot_id() { BOOT=""; read -r BOOT < "$BOOT_ID_FILE" 2>/dev/null || BOOT=""; }

# Direct-call POST helper (NOT via $() -- subshell strands globals).
# Sets HTTP_CODE + HTTP_BODY; 000 = network failure or timeout.
# T72: the body (pairing code, challenge, signature) goes through stdin,
# never argv -- /proc/<pid>/cmdline is world-readable. printf is a
# builtin, so the body never appears in any process's argv.
# HTTP_DEADLINE (absolute monotonic, 0 = none) caps --max-time, so a
# call never runs past the pending claim's deadline.
api_post() {
  local resp max="$HTTP_MAX_TIME"
  if [ "$HTTP_DEADLINE" -gt 0 ]; then
    mono_now
    if [ $(( HTTP_DEADLINE - NOW )) -lt "$max" ]; then max=$(( HTTP_DEADLINE - NOW )); fi
    if [ "$max" -lt 1 ]; then HTTP_CODE=000; HTTP_BODY=""; return 0; fi
  fi
  resp="$(printf '%s' "$2" | curl -sS --connect-timeout "$HTTP_CONNECT_TIMEOUT" --max-time "$max" \
    -w $'\n%{http_code}' -X POST "$API_BASE$1" \
    -H 'Content-Type: application/json' --data-binary @-)" \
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
  if ! cf_select_asset; then
    log "ERROR: no pinned cloudflared for architecture '$(uname -m)' -- refusing to run"
    # Distinct, NON-pairable state: /api/pair accepts only idle/error.
    status_write unsupported "no pinned cloudflared for architecture $(uname -m)"
    exit 0   # fail closed; a restart loop cannot fix the architecture
  fi
  mkdir -p "$BIN_DIR"
  if [ -x "$CF_BIN" ] && verify "$CF_BIN"; then
    return 0
  fi
  if [ -e "$CF_BIN" ]; then
    log "cloudflared present but FAILS pin verification -- replacing"
    rm -f "$CF_BIN"
  fi
  # Partial files from downloads killed mid-transfer (TERM, power loss).
  rm -f "$BIN_DIR"/.cf-download.*
  log "Downloading cloudflared ${CF_VERSION} (${CF_ASSET})..."
  local tmp="$BIN_DIR/.cf-download.$$"
  if ! curl -fsSL --connect-timeout "$HTTP_CONNECT_TIMEOUT" --max-time 600 "$CF_URL" -o "$tmp"; then
    rm -f "$tmp"
    log "ERROR: cloudflared download failed"
    exit 1
  fi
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

# -- 2. Local identity ---------------------------------------------
# Identity = device-id + claimed (+ has-fetched). Order of removal is
# claimed -> has-fetched -> claim-pending -> device-id, so a crash
# part-way always leaves "unclaimed" (which re-registers anyway). Local
# state only: never called on an ambiguous server signal.
clear_identity() {
  rm -f "$CLAIMED_FLAG" "$FETCHED_FLAG" "$CLAIM_PENDING_FILE" "$CLAIM_EXPIRED_FILE" "$DEVICE_ID_FILE"
  DEVICE_ID=""
  DEVICE_NAME=""
  TUNNEL_TOKEN=""
  CONN_EPOCH=""
}

# Read identity at the top of every main-loop pass. Inconsistent local
# state (claimed without a UUID device-id) cannot authenticate and is
# reset to unclaimed; has-fetched without claimed is a leftover of an
# interrupted clear and must not arm the kill-switch for the next
# identity.
load_identity() {
  DEVICE_ID=""
  if [ -s "$DEVICE_ID_FILE" ]; then
    DEVICE_ID="$(head -n1 "$DEVICE_ID_FILE" | tr -d '[:space:]')"
  fi
  if [ -f "$CLAIMED_FLAG" ]; then
    if [[ "$DEVICE_ID" =~ $UUID_RE ]]; then
      log "Device identity: $DEVICE_ID"
    else
      log "claimed flag without a valid device-id -- resetting to unclaimed"
      clear_identity
    fi
  else
    rm -f "$FETCHED_FLAG"
  fi
}

# Install-time Ed25519 public key, raw 32 bytes, base64url no pad.
public_key_b64url() {
  if [ -z "$PUBLIC_KEY" ]; then
    PUBLIC_KEY="$(openssl pkey -in "$KEY_FILE" -pubout -outform DER | tail -c 32 | basenc --base64url | tr -d '=')"
  fi
  printf '%s' "$PUBLIC_KEY"
}

# -- 3. Claim gate (pre-pair idle; no token polling) --------------
# Unclaimed devices get uniform 401 from token (anti-enumeration, by
# design) -- so we NEVER poll token pre-claim. Idle on the code file
# volumio drops (local stat only, zero network). Retries back off
# (doubling, 60s cap) so a code-spamming volumio can't make this
# wrapper hammer the API.
#
# T72 D-1: a NEW code re-registers the SAME install-time public key
# (register is mint-only, T60: the server mints a fresh deviceId; the
# key is the identity). A staged key the sweep aged out (7 days) can no
# longer strand a device. Abandoned staged rows age out via the sweep.
#
# T72 claim reconciliation (server contract C1/C2): claim.js commits
# (burns the code, binds the key) before it provisions the tunnel, so a
# timeout or 5xx can hide a committed claim. The claim is therefore
# RETRIED for the same deviceId + code, with a fresh challenge, until a
# terminal result: 200 (paired -- the server answers a replay of a claim
# this device already won with the same 200, C1) or 400 "code_invalid"
# (C2). Only a terminal result releases the deviceId. 429/503/network
# just retry, inside the pending claim's deadline.

# -- pending-claim record (CLAIM_PENDING_FILE) -----------------------
# One line: v1 <deviceId> <code> <bootId> <deadlineUptime> <deadlineWall>
# <ambiguous>. Written atomically and fsynced.
pending_save() {
  local tmp="$CLAIM_PENDING_FILE.tmp.$$"
  mono_now; wall_now; boot_id
  printf 'v1 %s %s %s %s %s %s\n' "$PENDING_ID" "$PENDING_CODE" "${BOOT:--}" \
    "$PENDING_DEADLINE" "$(( WALL + PENDING_DEADLINE - NOW ))" "$PENDING_AMBIG" > "$tmp"
  mv -f "$tmp" "$CLAIM_PENDING_FILE"
  sync "$CLAIM_PENDING_FILE" "$STATE_DIR" 2>/dev/null || sync
}

pending_clear() {
  PENDING_ID=""; PENDING_CODE=""; PENDING_DEADLINE=0; PENDING_AMBIG=0
  rm -f "$CLAIM_PENDING_FILE"
}

# Load the record left by an earlier run. Same boot: the uptime
# deadline stands (a restart never extends it). Different or unknown
# boot: uptime restarted, so the remaining time comes from the wall
# clock, clamped to [0, PAIR_CODE_TTL] (a Pi without an RTC can boot
# with an old clock), and the record is rebased onto this boot. An
# earlier run may have died mid-claim, so the outcome counts as unknown.
pending_load() {
  local v id code boot dl wdl amb rest remaining
  pending_clear_vars
  [ -f "$CLAIM_PENDING_FILE" ] || return 1
  read -r v id code boot dl wdl amb rest < "$CLAIM_PENDING_FILE" || true
  if [ "${v:-}" != v1 ] || ! [[ "${id:-}" =~ $UUID_RE ]] || ! [[ "${code:-}" =~ ^[A-Z0-9]{1,32}$ ]] ||
     ! [[ "${dl:-}" =~ ^[0-9]+$ ]] || ! [[ "${wdl:-}" =~ ^[0-9]+$ ]]; then
    log "Unreadable claim-pending record -- discarding it"
    rm -f "$CLAIM_PENDING_FILE"
    return 1
  fi
  mono_now; boot_id
  PENDING_ID="$id"; PENDING_CODE="$code"; PENDING_AMBIG=1
  if [ -n "$BOOT" ] && [ "$boot" = "$BOOT" ]; then
    PENDING_DEADLINE="$dl"
  else
    wall_now
    remaining=$(( wdl - WALL ))
    if [ "$remaining" -lt 0 ]; then remaining=0; fi
    if [ "$remaining" -gt "$PAIR_CODE_TTL" ]; then remaining="$PAIR_CODE_TTL"; fi
    PENDING_DEADLINE=$(( NOW + remaining ))
  fi
  pending_save
  return 0
}

pending_clear_vars() {
  PENDING_ID=""; PENDING_CODE=""; PENDING_DEADLINE=0; PENDING_AMBIG=0
}

# Expired claim: remember id + code so re-entering the same code reuses
# the id (a claim that committed after all then resolves via C1).
pending_expire() {
  printf '%s %s\n' "$PENDING_ID" "$PENDING_CODE" > "$CLAIM_EXPIRED_FILE"
  pending_clear
}

# Start a pending claim for a newly received code. The same code as an
# expired claim reuses that deviceId; otherwise a fresh register.
# Sets CLAIM_STAGE=register + HTTP_CODE on a failed register.
pending_begin() {
  local code="$1" code_at="$2" eid ecode id
  if [ -f "$CLAIM_EXPIRED_FILE" ]; then
    read -r eid ecode < "$CLAIM_EXPIRED_FILE" || true
    rm -f "$CLAIM_EXPIRED_FILE"
    if [ "${ecode:-}" = "$code" ] && [[ "${eid:-}" =~ $UUID_RE ]]; then
      log "Same code as an unconfirmed claim -- retrying it for $eid"
      PENDING_ID="$eid"; PENDING_CODE="$code"; PENDING_AMBIG=1
      PENDING_DEADLINE=$(( code_at + PAIR_CODE_TTL ))
      DEVICE_ID="$eid"
      printf '%s\n' "$DEVICE_ID" > "$DEVICE_ID_FILE"
      pending_save
      return 0
    fi
  fi
  CLAIM_STAGE=register
  api_post /api/devices/register "{\"publicKey\":\"$(public_key_b64url)\"}"
  [ "$HTTP_CODE" = "200" ] || return 1
  id="$(printf '%s' "$HTTP_BODY" | json_field deviceId)"
  if ! [[ "$id" =~ $UUID_RE ]]; then
    log "register returned no usable deviceId"
    HTTP_CODE=000
    return 1
  fi
  DEVICE_ID="$id"
  printf '%s\n' "$DEVICE_ID" > "$DEVICE_ID_FILE"
  chmod 0644 "$DEVICE_ID_FILE"
  log "Registered for this code: $DEVICE_ID"
  PENDING_ID="$id"; PENDING_CODE="$code"; PENDING_AMBIG=0
  PENDING_DEADLINE=$(( code_at + PAIR_CODE_TTL ))
  pending_save
  return 0
}

# One claim attempt for the pending (deviceId, code), fresh challenge.
# Classifies into CLAIM_OUTCOME:
#   paired    200
#   rejected  terminal: 400 "code_invalid" (C2); or, before any attempt's
#             outcome was ever unknown, any 4xx other than 429 (that
#             request did not commit and no earlier one can have)
#   retry     everything else -- 429/503/5xx/network, a failed challenge,
#             or a non-terminal 400 once an outcome was unknown (pre-C1
#             servers answer a replay of a committed claim with 400)
# A network failure or 5xx after the claim was sent marks the claim
# ambiguous (persisted).
claim_attempt() {
  DEVICE_ID="$PENDING_ID"
  CLAIM_STAGE=challenge
  if ! get_signed_challenge; then
    CLAIM_OUTCOME=retry
    return 0
  fi
  CLAIM_STAGE=claim
  api_post /api/devices/claim \
    "{\"code\":\"$PENDING_CODE\",\"deviceId\":\"$PENDING_ID\",\"challenge\":\"$CHALLENGE\",\"signature\":\"$SIGNATURE\"}"
  case "$HTTP_CODE" in
    200) CLAIM_OUTCOME=paired ;;
    429) CLAIM_OUTCOME=retry ;;
    000|5??)
      CLAIM_OUTCOME=retry
      if [ "$PENDING_AMBIG" != 1 ]; then
        PENDING_AMBIG=1
        pending_save
      fi
      ;;
    4??)
      if [ "$(printf '%s' "$HTTP_BODY" | json_top error)" = '"code_invalid"' ] || [ "$PENDING_AMBIG" != 1 ]; then
        CLAIM_OUTCOME=rejected
      else
        CLAIM_OUTCOME=retry
      fi
      ;;
    *) CLAIM_OUTCOME=retry ;;
  esac
}

claim_succeeded() {
  durable_touch "$CLAIMED_FLAG"
  pending_clear
  rm -f "$CLAIM_EXPIRED_FILE"
}

# Sleep up to $1 s, but never past the pending deadline.
sleep_capped() {
  local s="$1"
  mono_now
  if [ "$PENDING_DEADLINE" -gt 0 ] && [ $(( PENDING_DEADLINE - NOW )) -lt "$s" ]; then
    s=$(( PENDING_DEADLINE - NOW ))
  fi
  if [ "$s" -gt 0 ]; then sleep "$s"; fi
}

claim_gate() {
  local backoff=5 code="" code_at=0
  # A claim left pending by an earlier run is resumed BEFORE any
  # pairable status is published.
  if pending_load; then
    DEVICE_ID="$PENDING_ID"
    log "Resuming the pending claim for $PENDING_ID"
    status_write claiming "confirming pairing with server"
  else
    log "Not claimed -- waiting for pairing code at $PAIR_DIR/code"
    status_write idle "${1:-waiting for pairing code}"
  fi
  while :; do
    if [ -n "$PENDING_ID" ]; then
      mono_now
      if [ "$NOW" -ge "$PENDING_DEADLINE" ]; then
        log "Claim for $PENDING_ID not confirmed before its deadline -- giving up for now"
        pending_expire
        status_write error "pairing not confirmed -- enter the code again or a new one"
        backoff=5
        continue
      fi
      if [ "$PENDING_AMBIG" = 1 ]; then
        status_write claiming "confirming pairing with server"
      else
        status_write claiming "code received"
      fi
      HTTP_DEADLINE="$PENDING_DEADLINE"
      claim_attempt
      HTTP_DEADLINE=0
      case "$CLAIM_OUTCOME" in
        paired)
          claim_succeeded
          log "Claim succeeded -- device paired"
          return 0
          ;;
        rejected)
          log "Claim rejected (HTTP $HTTP_CODE)"
          pending_clear
          status_write error "claim failed HTTP $HTTP_CODE"
          ;;
        retry)
          log "Claim not confirmed ($CLAIM_STAGE HTTP $HTTP_CODE) -- retrying for $PENDING_ID in ${backoff}s"
          ;;
      esac
      sleep_capped "$backoff"
      backoff=$(( backoff * 2 )); if [ "$backoff" -gt 60 ]; then backoff=60; fi
      continue
    fi
    if [ -f "$PAIR_DIR/code" ]; then
      code="$(head -c 32 "$PAIR_DIR/code" | tr -cd 'A-Za-z0-9' | tr 'a-z' 'A-Z')"
      rm -f "$PAIR_DIR/code"
      mono_now
      code_at=$NOW
      if [ -z "$code" ]; then
        status_write error "claim prep failed (empty code)"
        continue
      fi
    elif [ -z "$code" ]; then
      sleep 5
      continue
    fi
    mono_now
    if [ $(( NOW - code_at )) -ge "$PAIR_CODE_TTL" ]; then
      log "Pairing code expired before it could be registered -- dropping it"
      status_write error "pairing code expired -- enter a new one"
      code=""
      continue
    fi
    status_write claiming "code received"
    if pending_begin "$code" "$code_at"; then
      code=""
      backoff=5
      continue
    fi
    log "Register failed (HTTP $HTTP_CODE) -- keeping the code, retry in ${backoff}s"
    status_write claiming "server busy -- retrying"
    sleep "$backoff"
    backoff=$(( backoff * 2 )); if [ "$backoff" -gt 60 ]; then backoff=60; fi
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
  TOKEN_BOUND=""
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
    503)
      TOKEN_RESULT=retry
      # Server contract C3: token.js's authenticated "bound, tunnel not
      # provisioned yet" 503 carries a top-level boolean "bound": true;
      # the limiter/middleware 503s never do. Only a unique top-level
      # JSON true counts.
      if [ "$(printf '%s' "$HTTP_BODY" | json_top bound)" = true ]; then
        TOKEN_BOUND=1
      fi
      ;;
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

# T72 D-1: called after a revoke 401, with the tunnel already DOWN
# (the 401 is the kill-switch; fail closed). Identity is kept while
# confirming. After REVOKE_CONFIRM_DELAY, a fresh challenge + token
# fetch decides (CONFIRM_RESULT):
#   cleared  second 401: identity cleared, back to idle
#   ok       200: spurious 401; token/name/epoch set, resume
#   token    503: authed, so not revoked; back to the token loop
# Anything else is inconclusive: retry at the same pace, never clear.
confirm_revoke() {
  log "Device REVOKED by server (401) -- tunnel stopped; confirming in ${REVOKE_CONFIRM_DELAY}s"
  status_write revoked "verifying with server"
  while :; do
    mono_now
    sleep_until $(( NOW + REVOKE_CONFIRM_DELAY ))
    fetch_token
    case "$TOKEN_RESULT" in
      revoked)
        log "Revoke CONFIRMED (second 401) -- clearing identity; re-pair with a new code"
        clear_identity
        IDLE_DETAIL="access revoked -- enter a new pairing code"
        CONFIRM_RESULT=cleared
        return 0
        ;;
      ok)
        log "Revoke NOT confirmed (200) -- resuming"
        CONFIRM_RESULT=ok
        return 0
        ;;
      retry)
        # Ruled: a 503 resumes. Only a "bound": true 503 is
        # authenticated; any other 503 (limiter, middleware) proves
        # nothing either way.
        if [ "$TOKEN_BOUND" = 1 ]; then
          log "Revoke NOT confirmed (503, bound: authenticated, tunnel not provisioned) -- back to token loop"
        else
          log "Revoke NOT confirmed (503, not authenticated -- inconclusive) -- identity kept, back to token loop"
        fi
        CONFIRM_RESULT=token
        return 0
        ;;
      *)
        log "Revoke confirmation inconclusive ($TOKEN_RESULT, HTTP $HTTP_CODE) -- identity kept, retrying"
        ;;
    esac
  done
}

#   ok              -> tunnel token held, baseline epoch recorded
#   malformed/other -> exit 1 (systemd restarts)
#   revoked         -> confirm_revoke (D-1): cleared -> LOOP_NEXT=claim;
#                      ok -> token held; token(503) -> keep looping
#   unauth          -> log + slow retry (should not occur under the
#                      claim gate; never clears anything)
#   retry/nochallenge -> backoff
acquire_token() {
  status_write waiting-tunnel "claimed; fetching token"
  local backoff=5
  while :; do
    fetch_token
    if [ "$TOKEN_RESULT" = "revoked" ]; then
      confirm_revoke
      case "$CONFIRM_RESULT" in
        cleared) LOOP_NEXT=claim; return 0 ;;
        ok)      TOKEN_RESULT=ok ;;
        token)   status_write waiting-tunnel "tunnel not provisioned"; continue ;;
      esac
    fi
    case "$TOKEN_RESULT" in
      ok)
        # Durable BEFORE any further request: from here a 401 is the
        # revoke kill-switch (with confirmation), never "pre-first-fetch".
        durable_touch "$FETCHED_FLAG"
        conn_epoch_changed "$NEW_EPOCH" || true
        return 0
        ;;
      unauth)
        log "401 before first fetch (unexpected under claim gate) -- slow retry"
        status_write error "401 pre-first-fetch"
        sleep 60
        ;;
      retry)
        # Bound, no tunnel yet: the server re-provisions (C3); keep
        # polling with backoff, never time out, never clear identity.
        if [ "$TOKEN_BOUND" = 1 ]; then
          log "Bound; tunnel not provisioned yet. Retrying in ${backoff}s"
          status_write waiting-tunnel "tunnel not provisioned"
        else
          log "Token fetch unavailable (503). Retrying in ${backoff}s"
          status_write waiting-tunnel "server busy -- retrying"
        fi
        sleep "$backoff"
        backoff=$(( backoff * 2 )); if [ "$backoff" -gt 60 ]; then backoff=60; fi
        ;;
      nochallenge)
        log "challenge unavailable (HTTP $HTTP_CODE), retrying in ${backoff}s"
        sleep "$backoff"
        backoff=$(( backoff * 2 )); if [ "$backoff" -gt 60 ]; then backoff=60; fi
        ;;
      *)
        log "ERROR: token fetch failed ($TOKEN_RESULT, HTTP $HTTP_CODE)"
        exit 1
        ;;
    esac
  done
}

# -- cloudflared child control -------------------------------------
# T58b M-1: token via env (TUNNEL_TOKEN), never argv -- /proc/<pid>/cmdline
# is world-readable; /proc/<pid>/environ is owner-only.
# T72: the binary lives in a service-writable dir, so its sha256 is
# re-verified immediately before EVERY launch (boot, spurious-401
# resume, epoch restart); a mismatch exits 1 and the next start
# re-downloads it. This NARROWS the swap window, it does not close it:
# the service UID can still replace the file between this check and
# the exec (closing it needs a root-published immutable copy -- see the
# proposed ExecStartPre=+ publisher in T72-DESIGN.md). A TERM arriving
# while the child is being spawned is recorded (on_term) and honoured
# once CF_PID is known, so the new connector is never orphaned.
start_tunnel() {
  if ! verify "$CF_BIN"; then
    log "ERROR: cloudflared fails its sha256 pin before launch -- refusing to run it"
    status_write error "cloudflared failed pin verification"
    exit 1
  fi
  LAUNCHING=1
  TUNNEL_TOKEN="$TUNNEL_TOKEN" TUNNEL_GRACE_PERIOD="$CF_GRACE_PERIOD" "$CF_BIN" tunnel run &
  CF_PID=$!
  LAUNCHING=0
  if [ "$STOP_REQUESTED" = 1 ]; then
    stop_tunnel
    exit 0
  fi
}

# TERM/INT handler (installed in main). Expands CF_PID at signal time,
# so it always stops the CURRENT child (or nothing when none runs).
on_term() {
  if [ "$LAUNCHING" = 1 ]; then
    STOP_REQUESTED=1
    return 0
  fi
  stop_tunnel
  exit 0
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
#   revoked        -> kill cloudflared NOW, then confirm_revoke (D-1):
#                     cleared -> back to idle (LOOP_NEXT=claim); ok ->
#                     restart with the new token; 503 -> token loop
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
  local poll_start next
  mono_now
  next=$(( NOW + RECHECK_INTERVAL ))
  while :; do
    while mono_now; [ "$NOW" -lt "$next" ]; do
      sleep 5
      if ! kill -0 "$CF_PID" 2>/dev/null; then
        log "cloudflared exited -- restarting service for full re-auth"
        status_write error "tunnel process exited"
        exit 1
      fi
    done
    poll_start=$NOW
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
        stop_tunnel
        confirm_revoke
        case "$CONFIRM_RESULT" in
          cleared) LOOP_NEXT=claim; return 0 ;;
          token)   LOOP_NEXT=token; return 0 ;;
        esac
        # Spurious 401: fresh tunnel with the token just fetched. A
        # supplied epoch becomes the baseline; an omitted one keeps the
        # remembered value (else the next change would read as a first
        # baseline and a revoked session's socket would survive).
        if [ -n "$NEW_EPOCH" ]; then CONN_EPOCH="$NEW_EPOCH"; fi
        start_tunnel
        status_write running "tunnel healthy"
        mono_now
        next=$(( NOW + RECHECK_INTERVAL ))
        ;;
      *)
        log "recheck inconclusive ($TOKEN_RESULT, HTTP $HTTP_CODE) -- tunnel stays up, retry in ${RECHECK_RETRY}s"
        next=$(( poll_start + RECHECK_RETRY ))
        ;;
    esac
  done
}

main() {
  # Non-pairable until this run has decided (status.json survives
  # restarts, so a stale idle/error must not let /api/pair accept a code
  # before a pending claim is resumed).
  status_write starting "service starting"
  ensure_cloudflared
  load_api_base
  trap on_term TERM INT
  while :; do
    LOOP_NEXT=""
    load_identity
    if [ ! -f "$CLAIMED_FLAG" ]; then
      claim_gate "${IDLE_DETAIL:-}"
      IDLE_DETAIL=""
      DEVICE_NAME=""
      CONN_EPOCH=""
    fi
    acquire_token
    [ "$LOOP_NEXT" = "claim" ] && continue
    supervise
  done
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
