#!/bin/bash
# T73 key exposure: move a player from the 8c5a8e8 plugin + tunnel wrapper
# (keys in files that Volumio's web server returns to the LAN) to the fixed
# pair, or fall back to the old plugin for LAN use only.
#
#   t73-key-cutover.sh cutover  <stage> <sha256 of SHA256SUMS>
#   t73-key-cutover.sh verify   <stage> <sha256 of SHA256SUMS>
#   t73-key-cutover.sh rollback
#
# Runs as root from <stage>, a root-only directory (e.g. /root/t73-keystage)
# holding this script, index.js, ai-radio.js, litgui-tunnel-wrapper.sh,
# install.sh and SHA256SUMS over those five. Root executes and installs
# only from there. The plugin tree belongs to volumio, so everything read
# from it or written to it goes through a process running as volumio.
#
# cutover and rollback stop AND disable both services before they change
# anything, and enable them again only as the last step. Whatever ends the
# script early (an error, a signal, a power cut) therefore leaves both off,
# also after a reboot. Then: run it again, or run rollback.
#
# verify exit status: 0 all ok, 1 something failed, 2 nothing failed but
# something could not be decided (a timeout, no connection).
set -euo pipefail
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

P=/data/plugins/user_interface/litgui
WRAPPER=/usr/local/sbin/litgui-tunnel-wrapper
API_BASE=/etc/litgui-tunnel/api-base
DEFAULT_API_BASE=https://litgui.com
AI=/run/litgui-ai
PAIR=/var/lib/litgui-pair
STATUS_DIR=/run/litgui-tunnel
STATUS=$STATUS_DIR/status.json
VERIFY_DROP=$PAIR/verify-drop       # verify's synthetic drop (no dot: /music skips dot names)
BACKUP=/var/lib/litgui-t73-backup   # the first run's files; never overwritten
SELF=t73-key-cutover.sh
FILES="index.js ai-radio.js litgui-tunnel-wrapper.sh install.sh"
BOTH="volumio.service litgui-tunnel.service"

say() { echo "[cutover] $*"; }
die() { echo "[cutover] ERROR: $*" >&2; exit 1; }

# -- trust checks --------------------------------------------------------
# Root-owned and not writable by group or others; never a symlink.
root_only() {  # <path>
  local u m
  [ ! -L "$1" ] || die "$1 is a symlink"
  read -r u m < <(stat -c '%u %a' -- "$1") || die "cannot inspect $1"
  [ "$u" = 0 ] || die "$1 is not owned by root"
  [ $(( 8#$m & 8#22 )) = 0 ] || die "$1 is writable by group or others (mode $m)"
}

# The script's own directory becomes the working directory, and files in it
# are used by relative name: a later rename of an ancestor can't redirect
# them. "/" may be writable by others (it is 0777 in Volumio's image; that
# is reported, not accepted for any other ancestor).
enter_stage() {
  local d f
  cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")"
  d="$(pwd -P)"
  for f in . "$SELF"; do root_only "$f"; done
  while [ "$d" != / ]; do root_only "$d"; d="$(dirname -- "$d")"; done
  [ "$(stat -c %u /)" = 0 ] || die "/ is not owned by root"
  if [ $(( 8#$(stat -c %a /) & 8#22 )) != 0 ]; then say "note: / is writable by others on this system (mode $(stat -c %a /))"; fi
}

check_stage() {  # <stage> <sha256 of SHA256SUMS>
  local f
  [ "$(cd -P -- "$1" && pwd -P)" = "$(pwd -P)" ] || die "run the script from the stage directory it belongs to"
  for f in $FILES SHA256SUMS; do
    [ -f "$f" ] || die "$f missing from the stage"
    root_only "$f"
  done
  [[ "$2" =~ ^[0-9a-f]{64}$ ]] || die "the second argument must be the sha256 of SHA256SUMS"
  [ "$(sha256sum < SHA256SUMS | cut -d' ' -f1)" = "$2" ] || die "SHA256SUMS is not the expected one"
  # shellcheck disable=SC2086
  [ "$(sed 's/^[0-9a-f]\{64\} [ *]//' SHA256SUMS | sort | paste -sd' ')" = "$(printf '%s\n' $FILES "$SELF" | sort | paste -sd' ')" ] ||
    die "SHA256SUMS must name exactly the five stage files"
  sha256sum -c --quiet SHA256SUMS || die "the stage does not match SHA256SUMS"
}

# A directory entry: "absent", or "dir" for a real directory; else refused.
dir_state() {
  if [ -L "$1" ]; then die "$1 is a symlink"; fi
  if [ ! -e "$1" ]; then echo absent; return 0; fi
  [ -d "$1" ] || die "$1 is not a directory"
  echo dir
}

# The secret directories may be absent, never redirected.
check_secret_dirs() {
  local d s
  for d in /run /var /var/lib; do
    [ -d "$d" ] || die "$d is not a directory"
    root_only "$d"
  done
  for d in "$AI" "$PAIR" "$STATUS_DIR"; do s="$(dir_state "$d")" || exit 1; done
}

# -- the volumio-owned plugin tree ----------------------------------------
as_volumio() { runuser -u volumio -- "$@"; }
tree_read() { as_volumio cat -- "$P/$1"; }
tree_write() {  # <name> <source file, opened by root>
  # shellcheck disable=SC2016
  as_volumio sh -c 'umask 022; cat > "$1.new" && chmod 0755 "$1.new" && mv -fT -- "$1.new" "$1"' sh "$P/$1" < "$2"
}
sha_of() { sha256sum | cut -d' ' -f1; }

# The installer takes its API base from an api-base file next to it. Every
# value must agree: a different origin would clear the pairing.
check_api_base() {
  local root_value tree_value
  root_only "$API_BASE"
  root_value="$(head -c 200 "$API_BASE" | tr -d '[:space:]')"
  [[ "$root_value" =~ ^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?$ ]] || die "$API_BASE holds no https origin"
  if as_volumio test -e "$P/api-base"; then
    tree_value="$(as_volumio timeout 5 head -c 200 "$P/api-base" | tr -d '[:space:]')" || die "cannot read $P/api-base"
  else
    tree_value="$DEFAULT_API_BASE"
  fi
  [ "$tree_value" = "$root_value" ] || die "the plugin's api-base differs from $API_BASE -- installing would clear the pairing"
  rm -f api-base
  printf '%s\n' "$root_value" > api-base
  chmod 0644 api-base
  API_VALUE="$root_value"
  say "API base kept: $root_value"
}

# -- services --------------------------------------------------------------
state_of() { echo "$1: $(systemctl is-active "$1" 2>/dev/null || true), $(systemctl is-enabled "$1" 2>/dev/null || true)"; }

on_exit() {
  local rc=$? s off=1
  trap - EXIT
  # shellcheck disable=SC2086
  systemctl disable --now $BOTH 2>&1 || true
  say "NOT FINISHED (exit $rc). State now:"
  for s in $BOTH; do
    say "  $(state_of "$s")"
    [ "$(state_of "$s")" = "$s: inactive, disabled" ] || [ "$(state_of "$s")" = "$s: failed, disabled" ] || off=0
  done
  if [ "$off" = 1 ]; then say "Both are off, also after a reboot. Run cutover again, or rollback."
  else say "WARNING: NOT both off. Keys may be readable on the LAN: stop and disable both by hand."; fi
  exit "$rc"
}

stop_both() {
  local s left
  trap on_exit EXIT
  trap 'exit 1' INT TERM HUP
  # shellcheck disable=SC2086
  systemctl disable --now $BOTH
  for s in $BOTH; do
    if systemctl is-active --quiet "$s"; then die "$s is still running"; fi
  done
  left="$(ss -Hltn '( sport = :3000 or sport = :3001 or sport = :7777 )')" || die "cannot list listening ports"
  [ -z "$left" ] || die "something still listens on 3000, 3001 or 7777"
  say "both services stopped and disabled; nothing listens on 3000, 3001 or 7777 (any address)"
}

finish() { trap - EXIT INT TERM HUP; }

# -- purge -------------------------------------------------------------------
purge() {
  local p
  check_secret_dirs
  for p in "$STATUS" "$AI/token" "$AI"/.token.* "$PAIR/code" "$PAIR"/.code.* "$VERIFY_DROP"; do
    rm -f -- "$p" || true
    if [ -e "$p" ] || [ -L "$p" ]; then die "could not remove $p"; fi
  done
}

# Type, mode and owner only: a link's target is the secret.
prove_empty() {
  local d s out
  check_secret_dirs
  for d in "$AI" "$PAIR"; do
    s="$(dir_state "$d")" || exit 1
    if [ "$s" = absent ]; then say "$d: absent"; continue; fi
    out="$(find "$d" -mindepth 1 -printf '%y %m %u:%g %p\n')" || die "cannot inspect $d"
    [ -z "$out" ] || { echo "$out"; die "something is left in $d"; }
    say "$d: empty ($(stat -c '%a %U:%G' "$d"))"
  done
  if [ -e "$STATUS" ] || [ -L "$STATUS" ]; then die "$STATUS is left"; fi
}

# -- commands ----------------------------------------------------------------
cutover() {
  local f
  check_stage "$1" "$2"
  check_secret_dirs
  root_only /usr/local/sbin
  as_volumio test -f "$P/index.js" || die "no LitGUI plugin at $P"
  check_api_base
  stop_both
  if [ "$(dir_state "$BACKUP")" = absent ]; then
    rm -rf "$BACKUP.tmp"; mkdir -m 0700 "$BACKUP.tmp"
    for f in $FILES; do tree_read "$f" > "$BACKUP.tmp/$f"; done
    cp "$WRAPPER" "$BACKUP.tmp/sbin-wrapper"
    cp /etc/systemd/system/litgui-tunnel.service "$BACKUP.tmp/"
    sync; mv -T "$BACKUP.tmp" "$BACKUP"
  fi
  root_only "$BACKUP"
  say "backup: $BACKUP"
  purge
  prove_empty
  for f in $FILES; do
    tree_write "$f" "$f"
    [ "$(tree_read "$f" | sha_of)" = "$(sha_of < "$f")" ] || die "$P/$f differs from the stage"
  done
  sync
  LITGUI_NO_START=1 bash "$(pwd -P)/install.sh"
  cmp litgui-tunnel-wrapper.sh "$WRAPPER" || die "$WRAPPER is not the new wrapper"
  [ "$(cat "$API_BASE")" = "$API_VALUE" ] || die "$API_BASE changed"
  prove_empty
  sync
  # shellcheck disable=SC2086
  systemctl enable $BOTH
  # shellcheck disable=SC2086
  systemctl start $BOTH
  finish
  say "DONE: both parts are new and running. Run verify in about two minutes."
}

rollback() {
  local f
  [ "$(dir_state "$BACKUP")" = dir ] || die "no $BACKUP (cutover never got to change anything)"
  root_only "$BACKUP"
  check_secret_dirs
  stop_both
  purge
  prove_empty
  # Only the plugin's own code goes back. The old wrapper never does; the
  # tunnel unit stays installed, stopped and disabled.
  for f in index.js ai-radio.js; do tree_write "$f" "$BACKUP/$f"; done
  # The old plugin writes a pairing code to an ordinary file. It refuses
  # codes while status.json is missing (409); without access to the drop
  # directory it could not write one either. install.sh undoes this.
  if [ "$(dir_state "$PAIR")" = dir ]; then chown -h root:root "$PAIR"; chmod 0700 "$PAIR"; fi
  sync
  systemctl enable volumio.service
  systemctl start volumio.service
  finish
  say "DONE: old plugin for LAN use; tunnel, cloud access, pairing and AI off until cutover is run again."
}

# -- verify ------------------------------------------------------------------
FAILED=0
UNDECIDED=0
ok() { echo "ok            $1"; }
bad() { echo "FAIL          $1"; FAILED=$((FAILED + 1)); }
unsure() { echo "INCONCLUSIVE  $1"; UNDECIDED=$((UNDECIDED + 1)); }
chk() { if [ "$2" = "$3" ]; then ok "$1: $2"; else bad "$1: got '$2', want '$3'"; fi; }

# "<code>/<size>/<clean|SECRET>" of a response, or "none" when there was no
# complete one. The body is only searched, never shown. Pipes only: no
# secret in argv or in a file. -g: the URL is sent as written.
probe() {  # <url> <file descriptor text: secrets, one per line>
  local meta
  if ! meta="$(set -o pipefail
      curl -gs -m 5 -w '\n%{http_code}/%{size_download}\n' "$1" | LC_ALL=C awk -v n="$2" '
        BEGIN { while ((getline s < n) > 0) if (s != "") want[++k] = s; if (!k) exit 3 }
        { for (i = 1; i <= k; i++) if (index($0, want[i])) hit = 1; last = $0 }
        END { if (!k) exit 3; print last "/" (hit ? "SECRET" : "clean") }')"; then
    echo none; return 0
  fi
  printf '%s\n' "$meta"
}

drop_cleanup() { as_volumio rm -f -- "$VERIFY_DROP" || true; }

verify() {
  local f s r c port base route url ctl size none real made name text
  check_stage "$1" "$2"
  check_secret_dirs
  for f in $FILES; do chk "plugin $f" "$(tree_read "$f" | sha_of)" "$(sha_of < "$f")"; done
  chk "installed wrapper" "$(sha_of < "$WRAPPER")" "$(sha_of < litgui-tunnel-wrapper.sh)"
  for s in $BOTH; do
    chk "service" "$(state_of "$s")" "$s: active, enabled"
    f="$P/index.js"; [ "$s" = volumio.service ] || f="$WRAPPER"
    chk "$s started after its file was installed" \
      "$([ "$(date -d "$(systemctl show -P ActiveEnterTimestamp "$s")" +%s)" -ge "$(stat -c %Z "$f")" ] && echo yes || echo no)" yes
  done
  chk "$AI" "$(stat -c '%F %a %U:%G' "$AI")" "directory 2750 litgui-tunnel:volumio"
  chk "$PAIR" "$(stat -c '%F %a %U:%G' "$PAIR")" "directory 2770 volumio:litgui-tunnel"
  chk "token" "$(stat -c '%F %U:%G' "$AI/token" 2>&1)" "symbolic link litgui-tunnel:volumio"
  chk "token fields, 1-3600 s left" \
    "$(readlink "$AI/token" | awk -v n="$(date +%s)" '{ print NF, ($1 > n && $1 <= n + 3600) ? "yes" : "no" }')" "7 yes"
  if r="$(find "$AI" "$PAIR" -mindepth 1 ! -type l -printf x)"; then chk "entries that are not links" "${#r}" 0; else bad "cannot inspect the secret directories"; fi
  if r="$(journalctl -u litgui-tunnel --since "$(systemctl show -P ActiveEnterTimestamp litgui-tunnel)" --no-pager -o cat)"; then
    chk "wrapper AI errors since its start" "$(grep -c 'AI playlists disabled' <<< "$r" || true)" 0
  else unsure "cannot read the wrapper's journal"; fi

  # an unsigned status: the plugin has its keys (else ai_not_ready) and refuses the caller
  if r="$(curl -s -m 10 -X POST http://127.0.0.1:3000/api/v1/pluginEndpoint -H 'Content-Type: application/json' \
      -d '{"endpoint":"litgui-ai","data":{"op":"status"}}')"; then
    chk "AI status op" "$(grep -oE 'unauthorized|ai_not_ready|"success":true' <<< "$r" | head -n1)" unauthorized
  else unsure "AI status op: no answer"; fi

  # Routes. Each has a control, a harmless public file it does return, so a
  # dead route can't pass. The secret's name must get an answer that holds
  # no secret and equals the answer for a made-up name of the same length (a
  # 404 page repeats the name). The pairing drop is a synthetic one.
  text="VERIFY$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
  trap drop_cleanup EXIT
  trap 'exit 1' INT TERM HUP
  drop_cleanup
  as_volumio ln -s "$text" "$VERIFY_DROP"
  local art=/volumio/app/plugins/miscellanea/albumart/default.jpg
  while read -r route ctl f; do
    size="$(stat -c %s "$f")"
    for port in 3000 3001; do
      if [ "$port" = 3001 ] && [ "${route#/music}" != "$route" ]; then continue; fi  # not served there
      url="http://127.0.0.1:$port"
      name=":$port${route/\%s/...}"
      c="$(probe "$url$ctl" <(echo "$text"))"
      if [ "$c" = none ]; then unsure "$name: control got no answer"; continue; fi
      if [ "$c" != "200/$size/clean" ]; then bad "$name: control got $c, want 200/$size"; continue; fi
      for base in run/litgui-ai/token var/lib/litgui-pair/verify-drop; do
        none="${base##*/}"; none="${base%/*}/${none//?/z}"
        if [ "$base" = run/litgui-ai/token ]; then real="$(probe "$url${route/\%s/$base}" <({ readlink "$AI/token" || cat "$AI/token"; } | tr ' ' '\n' | awk 'length >= 32'))"
        else real="$(probe "$url${route/\%s/$base}" <(echo "$text"))"; fi
        made="$(probe "$url${route/\%s/$none}" <(echo "$text"))"
        if [ "${real%/SECRET}" != "$real" ]; then bad "$name $base: RETURNS THE SECRET"
        elif [ "$real" = none ] || [ "$made" = none ]; then unsure "$name $base: no answer (secret: $real; made-up name: $made)"
        else chk "$name $base" "$real" "$made"; fi
      done
    done
  done << EOF
/music/%s /music/etc/hostname /etc/hostname
/albumartd?path=/../%s /albumartd?path=/../etc/hostname /etc/hostname
/albumartd?path=/tmp/../%s /albumartd?path=/tmp/../etc/hostname /etc/hostname
/albumartd?sourceicon=../../../%s /albumartd?sourceicon=../../../etc/hostname /etc/hostname
/albumartd?sectionimage=../../../%s /albumartd?sectionimage=../../../etc/hostname /etc/hostname
/albumart?path=/../%s /albumart?sourceicon=miscellanea/albumart/default.jpg $art
/albumart?sourceicon=../../../%s /albumart?sourceicon=miscellanea/albumart/default.jpg $art
/tinyart/a/b?sourceicon=../../../%s /tinyart/a/b?sourceicon=zzzz $art
EOF
  drop_cleanup
  finish
  say "verify: $FAILED failed, $UNDECIDED inconclusive"
  if [ "$FAILED" != 0 ]; then exit 1; fi
  if [ "$UNDECIDED" != 0 ]; then
    say "(Volumio never answers /albumartd?sourceicon= or sectionimage= for a file it can't open: 8 such lines are expected)"
    exit 2
  fi
}

[ "$(id -u)" = 0 ] || die "run as root"
enter_stage
case "${1:-}:$#" in
  cutover:3|verify:3) "$1" "$2" "$3" ;;
  rollback:1) rollback ;;
  *) die "usage: $SELF cutover <stage> <sha256 of SHA256SUMS> | verify <stage> <sha256> | rollback" ;;
esac
