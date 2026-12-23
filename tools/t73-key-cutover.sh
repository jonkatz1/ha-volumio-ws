#!/bin/bash
# T73 key exposure: move a player from the 8c5a8e8 plugin + tunnel wrapper
# (keys in files that Volumio's web server returns to the LAN) to the fixed
# pair, or fall back to the old plugin for LAN use only. Run as root.
#
#   t73-key-cutover.sh cutover <stage dir>   (index.js ai-radio.js
#        litgui-tunnel-wrapper.sh install.sh SHA256SUMS)
#   t73-key-cutover.sh verify <stage dir>    read-only; prints no secret
#   t73-key-cutover.sh rollback
#
# cutover and rollback stop AND disable both services before they change
# anything, and enable them again only as the last step. Whatever ends the
# script early (an error, a signal, a power cut) therefore leaves both off,
# also after a reboot. Then: run it again, or run rollback.
set -euo pipefail

P=/data/plugins/user_interface/litgui
WRAPPER=/usr/local/sbin/litgui-tunnel-wrapper
AI=/run/litgui-ai
PAIR=/var/lib/litgui-pair
STATUS=/run/litgui-tunnel/status.json
BACKUP=/var/lib/litgui-t73-backup   # the first run's files; never overwritten
FILES="index.js ai-radio.js litgui-tunnel-wrapper.sh install.sh"
BOTH="volumio.service litgui-tunnel.service"

say() { echo "[cutover] $*"; }
die() { echo "[cutover] ERROR: $*" >&2; exit 1; }

stop_both() {
  local s port
  trap 'say "NOT FINISHED: volumio and litgui-tunnel are stopped and disabled. Run cutover again, or rollback."' EXIT
  trap 'exit 1' INT TERM HUP
  # shellcheck disable=SC2086
  systemctl disable --now $BOTH
  for s in $BOTH; do
    if systemctl is-active --quiet "$s"; then die "$s is still running"; fi
  done
  for port in 3000 3001 7777; do
    if (exec 3<> "/dev/tcp/127.0.0.1/$port") 2>/dev/null; then die "port $port still answers"; fi
  done
  say "both services stopped and disabled; ports 3000, 3001, 7777 closed"
}

purge() {
  local p
  rm -f -- "$STATUS"
  for p in "$AI/token" "$AI"/.token.* "$PAIR/code" "$PAIR"/.code.*; do
    rm -f -- "$p" || true
    if [ -e "$p" ] || [ -L "$p" ]; then die "could not remove $p"; fi
  done
}

# Type, mode and owner only: a link's target is the secret.
listing() { find "$AI" "$PAIR" -printf '%y %m %u:%g %p\n' 2>/dev/null || true; }
prove_empty() {
  say "secret directories (type mode owner path):"; listing
  [ -z "$(find "$AI" "$PAIR" -mindepth 1 -print 2>/dev/null)" ] || die "something is left in $AI or $PAIR"
  [ ! -e "$STATUS" ] || die "$STATUS is left"
}

finish() { trap - EXIT INT TERM HUP; }

cutover() {
  local stage f
  stage="$(cd "$1" && pwd -P)"
  (cd "$stage" && sha256sum -c --quiet SHA256SUMS) || die "stage does not match its SHA256SUMS"
  for f in $FILES; do [ -f "$stage/$f" ] || die "$f missing from the stage"; done
  [ -f "$P/index.js" ] || die "no LitGUI plugin at $P"
  stop_both
  if [ ! -d "$BACKUP" ]; then
    rm -rf "$BACKUP.tmp"; mkdir -m 0700 "$BACKUP.tmp"
    for f in $FILES; do cp -p "$P/$f" "$BACKUP.tmp/$f"; done
    cp -p "$WRAPPER" "$BACKUP.tmp/sbin-wrapper"
    cp -p /etc/systemd/system/litgui-tunnel.service "$BACKUP.tmp/"
    sync; mv "$BACKUP.tmp" "$BACKUP"
  fi
  say "backup: $BACKUP"
  purge
  prove_empty
  for f in $FILES; do install -o volumio -g volumio -m 0755 "$stage/$f" "$P/$f"; done
  sync
  (cd "$P" && sha256sum -c --quiet "$stage/SHA256SUMS") || die "copied files differ from the stage"
  LITGUI_NO_START=1 bash "$P/install.sh"
  cmp "$stage/litgui-tunnel-wrapper.sh" "$WRAPPER" || die "$WRAPPER is not the new wrapper"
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
  [ -d "$BACKUP" ] || die "no $BACKUP (cutover never got to change anything)"
  stop_both
  purge
  prove_empty
  # Only the plugin's own code goes back. The old wrapper never does; the
  # tunnel unit stays installed, stopped and disabled.
  for f in index.js ai-radio.js; do install -o volumio -g volumio -m 0755 "$BACKUP/$f" "$P/$f"; done
  # The old plugin writes a pairing code to an ordinary file. It refuses
  # codes while status.json is missing (409); without access to the drop
  # directory it could not write one either. install.sh undoes this.
  chown root:root "$PAIR"; chmod 0700 "$PAIR"
  sync
  systemctl enable volumio.service
  systemctl start volumio.service
  finish
  say "DONE: old plugin for LAN use; tunnel, cloud access, pairing and AI off until cutover is run again."
}

BAD=0
chk() { if [ "$2" = "$3" ]; then echo "ok    $1: $2"; else echo "FAIL  $1: got '$2', want '$3'"; BAD=1; fi; }
# Status and size only. -g: the URL is sent as written.
probe() { curl -gs -m 5 -o /dev/null -w '%{http_code}/%{size_download}' "$1" || true; }

verify() {
  local stage f s port base url real none
  stage="$(cd "$1" && pwd -P)"
  chk "plugin files" "$( (cd "$P" && sha256sum -c --quiet "$stage/SHA256SUMS") > /dev/null 2>&1 && echo new || echo differ)" new
  chk "installed wrapper" "$(cmp -s "$stage/litgui-tunnel-wrapper.sh" "$WRAPPER" && echo new || echo differs)" new
  for s in $BOTH; do chk "$s" "$(systemctl is-active "$s" || true)/$(systemctl is-enabled "$s" || true)" active/enabled; done
  for s in $BOTH; do
    f="$P/index.js"; [ "$s" = volumio.service ] || f="$WRAPPER"
    chk "$s started after its file was installed" \
      "$([ "$(date -d "$(systemctl show -P ActiveEnterTimestamp "$s")" +%s)" -ge "$(stat -c %Z "$f")" ] && echo yes || echo no)" yes
  done
  chk "$AI" "$(stat -c '%a %U:%G' "$AI")" "2750 litgui-tunnel:volumio"
  chk "$PAIR" "$(stat -c '%a %U:%G' "$PAIR")" "2770 volumio:litgui-tunnel"
  chk "token" "$(stat -c '%F %U:%G' "$AI/token" 2>&1)" "symbolic link litgui-tunnel:volumio"
  chk "token fields, seconds left within 1-3600" \
    "$(readlink "$AI/token" | awk -v n="$(date +%s)" '{ print NF, ($1 > n && $1 <= n + 3600) ? "yes" : "no" }')" "7 yes"
  chk "entries that are not links" "$(find "$AI" "$PAIR" -mindepth 1 ! -type l | wc -l)" 0
  chk "wrapper AI errors in the journal" "$(journalctl -u litgui-tunnel --since "$(systemctl show -P ActiveEnterTimestamp litgui-tunnel)" --no-pager | grep -c 'AI playlists disabled' || true)" 0
  # an unsigned status: the plugin has its keys (else ai_not_ready) and refuses the caller
  chk "AI status op" "$(curl -s -m 10 -X POST http://127.0.0.1:3000/api/v1/pluginEndpoint -H 'Content-Type: application/json' \
    -d '{"endpoint":"litgui-ai","data":{"op":"status"}}' | grep -oE 'unauthorized|ai_not_ready|success":true' | head -n1)" unauthorized
  # every route must answer for the real name exactly as for a name that does not exist
  # (of the same length: a 404 page repeats the name)
  for base in run/litgui-ai/token var/lib/litgui-pair/code; do
    none="${base##*/}"; none="${base%/*}/${none//?/z}"
    for port in 3000 3001; do
      for url in "/music/%s" "/albumartd?path=/../%s" "/albumartd?path=/tmp/../%s" "/albumartd?sourceicon=../../../%s" \
        "/albumartd?sectionimage=../../../%s" "/albumart?path=/../%s" "/albumart?sourceicon=../../../%s" "/tinyart/a/b?sourceicon=../../../%s"; do
        real="$(probe "http://127.0.0.1:$port${url/\%s/$base}")"
        chk ":$port${url/\%s/$base}" "$real" "$(probe "http://127.0.0.1:$port${url/\%s/$none}")"
      done
    done
  done
  if [ "$BAD" = 0 ]; then say "verify passed"; else die "verify failed"; fi
}

[ "$(id -u)" = 0 ] || die "run as root"
case "${1:-}" in
  cutover|verify) [ -n "${2:-}" ] || die "stage dir missing"; "$1" "$2" ;;
  rollback) rollback ;;
  *) die "usage: $0 cutover <stage> | verify <stage> | rollback" ;;
esac
