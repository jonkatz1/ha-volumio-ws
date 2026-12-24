#!/bin/bash
# LitGUI plugin install hook.
#
# Runs as ROOT during `volumio plugin install` (confirmed uid=0 on V4).
# Node deps are installed at PACKAGING time (store: volumio plugin
# package; one-liner: bootstrapper npm) -- no npm here (T61).
#
# Does ALL privileged setup ONCE, at install time, FULLY OFFLINE --
# never gates install on network. The service self-heals its own
# online steps (cloudflared download, device registration) at launch.
#   1. creates the unprivileged litgui-tunnel system user
#   2. generates the device Ed25519 keypair (Model B identity)
#   3. writes the root-owned API base file (override or prod default)
#   4. places the root-owned tunnel wrapper (pinned cloudflared)
#   5. creates the pairing drop dir + hardened systemd unit
#   6. asks for a pairing code if the player is not linked yet and there
#      is a terminal to ask on; the same question later: sudo litgui-link
#      (this script under that name)
#
# T72 privilege rule: the state dir (/var/lib/litgui-tunnel) and the
# pairing dir are writable by the service user once created. On every
# (re)install root therefore NEVER writes, truncates, chowns or chmods
# THROUGH a path component another UID can write: it only manages the
# directory entries themselves (whose parents are root-owned), creates
# new files in root-private staging and renames them in (rename never
# follows a symlink), and refuses symlinks where it expects directories.
# Root-trusted config lives under the root-owned /etc/litgui-tunnel.
#
# T59 source rule: the only files root reads from the package (the
# tunnel wrapper and the optional api-base override) come from THIS
# script's own directory, resolved physically (pwd -P) once at start,
# never from a fixed plugin path. The site one-liner runs this script
# from a root-private staging copy of the sha-verified zip (no
# override there -> prod default), so a staged run never reads the
# volumio-writable /data/plugins tree. Run from the plugin dir (store
# install, manual .26 path) its own directory is the plugin dir.
#
# Plain POSIX sh (Volumio documents install.sh as a bash script, but
# nothing here needs bash). LITGUI_INSTALL_LIB=1 makes the script define
# its functions and do nothing else (tests/plugin/install.test.sh).
#
# Volumio watches stdout for the "plugininstallend" marker; the unit
# stub hard-stops before it so an incomplete installer never reports
# success.

set -e

TUNNEL_USER="litgui-tunnel"
STATE_DIR="/var/lib/litgui-tunnel"
KEY_FILE="$STATE_DIR/device.key"
# Root-private staging for new files that end up in STATE_DIR: a sibling
# in root-owned /var/lib, so the final rename stays on one filesystem.
STAGING_PARENT="/var/lib"
CONF_DIR="/etc/litgui-tunnel"
API_BASE_FILE="$CONF_DIR/api-base"
DEFAULT_API_BASE="https://litgui.com"
PAIR_DIR="/var/lib/litgui-pair"
WRAPPER_DST="/usr/local/sbin/litgui-tunnel-wrapper"
LINK_DST="/usr/local/sbin/litgui-link"
UNIT_FILE="/etc/systemd/system/litgui-tunnel.service"
STATUS_FILE="/run/litgui-tunnel/status.json"
PLUGIN_DIR=""

die() {
  echo "ERROR: $*" >&2
  exit 1
}

# Create (if missing) and own a directory whose PARENT is root-owned.
# A symlink in its place is refused: chown/chmod would follow it.
ensure_dir() {  # <path> <mode> <owner:group>
  if [ -L "$1" ]; then die "$1 is a symlink -- refusing"; fi
  if [ ! -d "$1" ]; then (umask 077 && mkdir "$1"); fi
  if [ -L "$1" ] || [ ! -d "$1" ]; then die "$1 is not a directory -- refusing"; fi
  chown "$3" "$1"
  chmod "$2" "$1"
}

# Accept only an https origin (scheme://host[:port], no path); anything
# else -- including the first line of a file reached through a planted
# symlink -- is rejected and never echoed.
valid_api_base() {
  printf '%s' "$1" | grep -Eq '^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?$'
}

# First 200 bytes of a regular, non-symlink file, whitespace stripped.
# Only used for the install-time override next to this script (root-
# private in a staged run; in the plugin dir it is written by the
# installing administrator, volumio-owned, and volumio is root-equivalent
# anyway, H-1). The -L/-f checks plus valid_api_base bound what a swap
# race can leak; timeout bounds a FIFO.
read_small_file() {
  if [ -L "$1" ] || [ ! -f "$1" ]; then return 1; fi
  timeout 5 head -c 200 "$1" 2>/dev/null | tr -d '[:space:]'
}

# The physical directory of the script at <path> (normally "$0").
# Fails unless <path> is a regular, non-symlink file: a piped or
# `sh -c` run has no file of its own and would otherwise fall back to
# the caller's working directory. Every component is resolved (cd -P /
# pwd -P), so re-pointing a symlink in the invoked path after this
# returns can't redirect later reads.
script_dir() {  # <path>
  if [ -L "$1" ] || [ ! -f "$1" ]; then return 1; fi
  (cd -P -- "$(dirname -- "$1")" && pwd -P)
}

# -- 1. Unprivileged tunnel user --------------------------------
# cloudflared needs root to INSTALL, never to RUN. It runs as this
# no-login system user. Idempotent. Absolute paths -- root's PATH may
# omit /usr/sbin on some variants.
setup_user() {
  nologin="/usr/sbin/nologin"
  [ -x "$nologin" ] || nologin="/bin/false"
  if id "$TUNNEL_USER" >/dev/null 2>&1; then
    echo "User $TUNNEL_USER already exists, skipping"
  else
    echo "Creating system user $TUNNEL_USER..."
    /usr/sbin/useradd --system --no-create-home --shell "$nologin" "$TUNNEL_USER"
  fi
}

# -- 2. Device Ed25519 keypair (Model B identity) ---------------
# litgui-tunnel holds the private key; the cloud stores only the public
# key (registered by the SERVICE at claim time, not here). Key 0600 in a
# 0700 dir, both litgui-tunnel-owned, on a root-owned ancestor
# (/var/lib -- persistent, overlay upperdir=/mnt/ext) so volumio cannot
# traverse, rename, or substitute. Generated ONLY if absent --
# regenerating orphans a bound identity. Survives plugin updates and
# reinstalls over the top; uninstall.sh removes it, which ends the
# pairing. An existing key is the service's file and is never touched by
# root (T72: no chown/chmod through the service dir).
setup_key() {
  ensure_dir "$STATE_DIR" 0700 "$TUNNEL_USER:$TUNNEL_USER"
  if [ -e "$KEY_FILE" ] || [ -L "$KEY_FILE" ]; then
    echo "Device key already present, preserving bound identity"
    return 0
  fi
  echo "Generating device Ed25519 keypair..."
  stage="$(mktemp -d "$STAGING_PARENT/.litgui-install.XXXXXX")"
  (umask 077 && openssl genpkey -algorithm ed25519 -out "$stage/device.key")
  chown "$TUNNEL_USER:$TUNNEL_USER" "$stage/device.key"
  chmod 0600 "$stage/device.key"
  # rename(2): replaces whatever name sits there without following it;
  # -T refuses to move INTO a directory planted at that name.
  mv -T "$stage/device.key" "$KEY_FILE"
  rmdir "$stage"
}

# -- 3. API base (root-owned; service never reads volumio paths) --
# The SERVICE reads its API base from this root-owned file -- a
# volumio-writable source (config.json) would let a compromised
# volumio point the service at a hostile API. Install-time override:
# a one-line 'api-base' file next to this install.sh (its own
# directory, see the T59 source rule above), read ONCE here as root
# (install-time trust, same as this script). Absent (always, in the
# one-liner's staged run) -> prod default, re-asserted every install. (T72: no
# migration from the legacy state-dir file -- a device that must keep a
# non-prod API base keeps its override file in the plugin dir. Root
# never opens the legacy file; it is left for the SERVICE, whose own
# identity it describes: the wrapper keeps a pre-T72 identity only if
# that file names the current base, then removes it.)
setup_api_base() {
  ensure_dir "$CONF_DIR" 0755 root:root
  value=""
  if value="$(read_small_file "$PLUGIN_DIR/api-base")" && [ -n "$value" ]; then
    source_name="override"
  else
    value="$DEFAULT_API_BASE"
    source_name="default"
  fi
  if ! valid_api_base "$value"; then
    echo "WARNING: $source_name API base is not an https origin -- using $DEFAULT_API_BASE"
    value="$DEFAULT_API_BASE"
    source_name="default"
  fi
  echo "Using API base ($source_name): $value"
  tmp="$(mktemp "$CONF_DIR/.api-base.XXXXXX")"
  printf '%s\n' "$value" > "$tmp"
  chmod 0644 "$tmp"
  mv -f "$tmp" "$API_BASE_FILE"
}

# -- 4. Tunnel wrapper (root-owned launcher) ---------------------
# The unit's ExecStart. Root-owned in a root-owned dir: its pinned
# cloudflared version+sha256 are tamper-proof. The wrapper (running
# as litgui-tunnel) self-heals the binary into $STATE_DIR/bin -- no
# network needed at install.
setup_wrapper() {
  place_command litgui-tunnel-wrapper.sh "$WRAPPER_DST"
  place_command install.sh "$LINK_DST"
}

place_command() {  # <file next to this script> <destination>
  src="$PLUGIN_DIR/$1"
  # A symlink could lead out of the installer's directory: refused.
  if [ -L "$src" ] || [ ! -f "$src" ]; then
    die "$1 missing from the installer's directory (or not a regular file)"
  fi
  cp "$src" "$2"
  chown root:root "$2"
  chmod 0755 "$2"
  echo "Placed $2"
}

# -- 4b. Pairing drop dir -----------------------------------------
# link_player leaves the code here; the SERVICE consumes and deletes it
# (claim is signed in service context). Owner root (writes), group
# litgui-tunnel (reads + deletes); no access for anyone else (2770), so
# not for volumio either: its web server hands the files it can read to
# the whole network. Older versions let volumio write here; what it left
# is removed.
setup_pair_dir() {
  ensure_dir "$PAIR_DIR" 2770 "root:$TUNNEL_USER"
  rm -rf -- "$PAIR_DIR/code" "$PAIR_DIR"/.code.*
}

# -- 5. Hardened systemd unit (systemd 252) -----------------------
# Runs the wrapper as litgui-tunnel, never root. Restart=on-failure
# honors the wrapper's exit semantics: nonzero -> retry (transient/
# network); exit 0 on SIGTERM -> stopped. A server revoke no longer
# exits (T72 D-1): the wrapper kills the tunnel, confirms the 401 and
# returns to idle, waiting for a new pairing code.
setup_unit() {
  cat > "$UNIT_FILE" << 'UNIT'
[Unit]
Description=LitGUI Cloud Tunnel (cloudflared)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=litgui-tunnel
Group=litgui-tunnel
ExecStart=/usr/local/sbin/litgui-tunnel-wrapper
Restart=on-failure
RestartSec=10
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=/var/lib/litgui-tunnel /var/lib/litgui-pair
RuntimeDirectory=litgui-tunnel
RuntimeDirectoryMode=0755
RuntimeDirectoryPreserve=yes
CapabilityBoundingSet=
SystemCallArchitectures=native
ProtectKernelModules=yes
ProtectKernelTunables=yes
MemoryDenyWriteExecute=yes

[Install]
WantedBy=multi-user.target
UNIT
  chmod 0644 "$UNIT_FILE"
  systemctl daemon-reload
  systemctl enable litgui-tunnel.service
  systemctl restart litgui-tunnel.service
  echo "litgui-tunnel service enabled + started"
}

# -- 6. Link the player to a LitGUI account ------------------------
# Only here. Volumio has no login, so any page on the player that took a
# code would take it from every guest on the network. The question is
# asked on the terminal itself (stdin is not the user's: the one-liner is
# piped into bash and runs this script through sudo), and the code is
# never an argument, in a shell history or in a file volumio can read.
# No terminal, an empty answer or none in 15 minutes changes nothing.
LINK_LATER="Not linked. To link later, run this on the player: sudo litgui-link"

has_terminal() { (: < /dev/tty) 2>/dev/null; }
read_answer() { ANSWER="$(timeout --foreground 900 head -n 1 < /dev/tty)" || true; }

# Linked, and to the server this player is set up for: the service drops a
# link made at another one as it starts (check_origin).
is_linked() {
  [ -f "$STATE_DIR/claimed" ] &&
    [ "$(timeout 5 head -c 512 "$STATE_DIR/api-origin" 2>/dev/null)" = "$(cat "$API_BASE_FILE")" ]
}

# One field of the service's status. The file is the service's: callers
# keep only characters that are safe on root's terminal.
status_field() {  # <name>
  timeout 5 head -c 4096 "$STATUS_FILE" 2>/dev/null | sed -n 's/.*"'"$1"'":"\([^"\\]*\)".*/\1/p' | head -n 1
}

# The player as its account's dashboard lists it: "Den" (ID 0b6f...).
link_label() {
  name="$(status_field name | LC_ALL=C tr -c "A-Za-z0-9 ._'()&\n-" '?' | cut -c1-50)"
  id="$(timeout 5 head -n 1 "$STATE_DIR/device-id" 2>/dev/null | LC_ALL=C tr -cd '0-9a-f-' | cut -c1-36)"
  if [ -n "$name" ]; then echo "\"$name\" (ID $id)"; else echo "ID $id"; fi
}

# The pairing is these entries of the service's directory. Root moves or
# removes the entries only, and only while the service is stopped.
move_link() {  # <from> <to>
  for f in claimed has-fetched claim device-id store; do
    if [ -e "$1/$f" ] || [ -L "$1/$f" ]; then mv -T "$1/$f" "$2/$f"; fi
  done
}
forget_link() {
  for f in claimed has-fetched claim device-id store; do rm -rf -- "$STATE_DIR/$f"; done
}

# While a new code is tried, the working link waits in KEEP; it comes
# back unless the new one holds, also when the terminal goes away.
KEEP=""
restore_link() {
  if [ -z "$KEEP" ]; then return 0; fi
  systemctl stop litgui-tunnel.service || true
  rm -rf -- "$PAIR_DIR/code"
  forget_link
  move_link "$KEEP" "$STATE_DIR"
  rmdir "$KEEP"
  KEEP=""
  systemctl start litgui-tunnel.service
}

# The code in the form the service takes, tagged with the server it is
# for; complete before it appears.
drop_code() {  # <code>
  stage="$(mktemp -d "$STAGING_PARENT/.litgui-install.XXXXXX")"
  (umask 077 && printf 'origin %s\n%s\n' "$(cat "$API_BASE_FILE")" "$1" > "$stage/code")
  chown "root:$TUNNEL_USER" "$stage/code"
  chmod 0640 "$stage/code"
  mv -T "$stage/code" "$PAIR_DIR/code"
  rmdir "$stage"
}

# 0 linked, 1 the server refused the code, 2 no answer yet, 3 no remote
# access on this processor. On a first install the service downloads
# cloudflared before it takes the code.
wait_for_link() {
  left=600
  while [ "$left" -gt 0 ]; do
    if is_linked; then return 0; fi
    case "$(status_field state)" in
      error) return 1 ;;
      unsupported) return 3 ;;
    esac
    sleep 2
    left=$((left - 2))
    if [ $((left % 30)) = 0 ]; then echo "Still working..."; fi
  done
  return 2
}

# Sets RESULT to wait_for_link's answer. (Not a return value: a caller
# testing it would switch set -e off in here.)
try_code() {  # <code>
  systemctl stop litgui-tunnel.service
  if is_linked; then
    trap restore_link EXIT
    trap 'exit 1' HUP INT TERM
    KEEP="$(mktemp -d "$STAGING_PARENT/.litgui-link.XXXXXX")"
    move_link "$STATE_DIR" "$KEEP"
  fi
  forget_link
  rm -f -- "$STATUS_FILE"
  drop_code "$1"
  systemctl start litgui-tunnel.service
  echo "Linking... the first time this can take a few minutes."
  RESULT=0
  wait_for_link || RESULT=$?
  if [ -n "$KEEP" ]; then
    if [ "$RESULT" = 0 ]; then rm -rf -- "$KEEP"; KEEP=""; else restore_link; fi
    trap - EXIT HUP INT TERM
  fi
}

link_player() {
  if ! has_terminal; then
    if is_linked; then echo "Link kept."; else echo "$LINK_LATER"; fi
    return 0
  fi
  dashboard="$(cat "$API_BASE_FILE")/dashboard"
  while :; do
    old=""
    echo ""
    if is_linked; then
      old="$(link_label)"
      echo "This player is linked: $old on its account's dashboard."
      echo "Enter keeps that. To link it to another account, type a new code from $dashboard."
    else
      echo "Remote access (optional): on $dashboard choose Pair and type the code here."
      echo "Enter skips it."
    fi
    printf 'Pairing code: '
    ANSWER=""
    read_answer
    code="$(printf '%s' "$ANSWER" | LC_ALL=C tr -cd 'A-Za-z0-9' | LC_ALL=C tr 'a-z' 'A-Z')"
    if [ -z "$code" ]; then
      if [ -n "$old" ]; then echo "Link kept."; else echo "$LINK_LATER"; fi
      return 0
    fi
    if [ "${#code}" -ne 8 ]; then
      echo "That is not a pairing code: a code has 8 letters and digits."
      continue
    fi
    if [ -n "$old" ]; then
      printf 'Replace the link %s? Type yes: ' "$old"
      ANSWER=""
      read_answer
      if [ "$ANSWER" != yes ]; then echo "Link kept."; return 0; fi
    fi
    try_code "$code"
    if [ "$RESULT" = 0 ]; then
      echo "Linked. Open the player from $dashboard"
      if [ -n "$old" ]; then
        echo "The old entry $old still takes a device slot on its account until it is removed on that dashboard."
      fi
      return 0
    fi
    if [ "$RESULT" = 3 ]; then
      echo "Remote access isn't supported on this player's processor."
      return 0
    elif [ "$RESULT" = 1 ]; then
      echo "The server refused the code. Possible reasons: a typo, older than 15 minutes, already used,"
      echo "your email address isn't confirmed yet, or your plan's device limit is reached."
    elif [ -z "$old" ]; then
      echo "Still working. LitGUI keeps trying; its Settings page on the player shows the result."
      return 0
    else
      echo "No answer from the server."
    fi
    if [ -n "$old" ]; then echo "The old link is back."; fi
  done
}

main() {
  echo "Installing LitGUI"
  PLUGIN_DIR="$(script_dir "$0")" ||
    die "cannot find install.sh's own directory -- run it by its path, not from stdin or a symlink"
  cd "$PLUGIN_DIR" || exit 1
  setup_user
  setup_key
  setup_api_base
  setup_wrapper
  setup_pair_dir
  setup_unit
  if is_linked; then
    echo "Link kept. To change it: sudo litgui-link"
  else
    link_player
  fi
  # -- 7. Completion marker -----------------------------------------
  echo "plugininstallend"
}

if [ "${LITGUI_INSTALL_LIB:-}" != 1 ]; then
  if [ "$(basename "$0")" = litgui-link ]; then
    [ "$(id -u)" = 0 ] || die "run it as: sudo litgui-link"
    link_player
  else
    main "$@"
  fi
fi
