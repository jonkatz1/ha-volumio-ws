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
#      (plus the optional AI runtime dir, tmpfiles; never fatal)
#   6. lets the player's page take a pairing code for an hour
#
# T73: the tunnel service is stopped AND disabled first and enabled again
# only as the last step, so an install that fails or is interrupted (a
# reboot included) leaves it off rather than running the old version.
# With it stopped, every AI token and pairing-code entry an earlier
# version left is removed (older versions kept them in files Volumio's
# web server hands to any LAN caller); if one can't be, the install fails.
# LITGUI_NO_START=1 leaves the service stopped and disabled at the end.
#
# T72 privilege rule: the state dir (/var/lib/litgui-tunnel) and the
# pairing dir are writable by unprivileged users once created. On every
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
UNIT_FILE="/etc/systemd/system/litgui-tunnel.service"
LINK_OPEN_FILE="$CONF_DIR/link-open"
BOOT_ID_FILE="/proc/sys/kernel/random/boot_id"
AI_TMPFILES="/etc/tmpfiles.d/litgui-ai.conf"
AI_DIR="/run/litgui-ai"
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
  printf '%s' "$1" | LC_ALL=C grep -Eq '^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?$'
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

# -- 0. Stop the old service, remove what it left (T73) ------------
stop_service() {
  [ -e "$UNIT_FILE" ] || return 0
  systemctl disable --now litgui-tunnel.service || die "could not stop litgui-tunnel"
  if systemctl is-active --quiet litgui-tunnel.service; then die "litgui-tunnel is still running"; fi
}

# Without status.json the plugin's /api/pair refuses codes (409), so
# nothing is dropped while the service is stopped. Only directory entries
# are removed, never followed; both directories' parents are root-owned.
purge_secrets() {
  rm -f -- "$STATUS_FILE"
  for d in "$AI_DIR" "$PAIR_DIR"; do
    if [ -L "$d" ]; then die "$d is a symlink -- refusing"; fi
  done
  for p in "$AI_DIR/token" "$AI_DIR"/.token.* "$PAIR_DIR/code" "$PAIR_DIR"/.code.*; do
    rm -f -- "$p" || true
    if [ -e "$p" ] || [ -L "$p" ]; then die "could not remove $p -- it may hold a key or a pairing code readable on the LAN"; fi
  done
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
  src="$PLUGIN_DIR/litgui-tunnel-wrapper.sh"
  # A symlink could lead out of the installer's directory: refused.
  if [ -L "$src" ] || [ ! -f "$src" ]; then
    die "litgui-tunnel-wrapper.sh missing from the installer's directory (or not a regular file)"
  fi
  cp "$src" "$WRAPPER_DST"
  chown root:root "$WRAPPER_DST"
  chmod 0755 "$WRAPPER_DST"
  echo "Tunnel wrapper placed at $WRAPPER_DST"
}

# -- 4b. Pairing drop dir -----------------------------------------
# volumio's /api/pair drops the code here (as a symlink's target text);
# the SERVICE consumes and deletes it (claim is signed in service
# context -- volumio never touches the key). Owner volumio (writes),
# group litgui-tunnel (reads + deletes); setgid so new files inherit
# the litgui-tunnel group; no access for anyone else (2770).
setup_pair_dir() {
  ensure_dir "$PAIR_DIR" 2770 "volumio:$TUNNEL_USER"
}

# -- 4c. AI runtime dir (T73 P1, design §4.2) ----------------------
# /run/litgui-ai holds the service's AI token link for the plugin (the
# keys are its target text; a link's own mode is always 0777, so this
# directory's mode is what keeps other users out):
# owner litgui-tunnel (writes), group volumio (reads), setgid so the link
# inherits the group, nobody else (2750). tmpfs: recreated at every boot
# by systemd-tmpfiles from this root-owned rule. Optional to the tunnel:
# a failure only disables AI and never aborts the install (the unit's
# ReadWritePaths entry is "-" prefixed, so a missing dir is ignored).
setup_ai_runtime() {
  if (umask 022 && printf 'd /run/litgui-ai 2750 %s volumio -\n' "$TUNNEL_USER" > "$AI_TMPFILES.tmp.$$" &&
      mv -f "$AI_TMPFILES.tmp.$$" "$AI_TMPFILES") 2>/dev/null; then
    systemd-tmpfiles --create "$AI_TMPFILES" || echo "AI runtime dir setup failed; AI disabled"
  else
    rm -f "$AI_TMPFILES.tmp.$$" 2>/dev/null || true
    echo "AI runtime dir setup failed; AI disabled"
  fi
}

# -- 5. Hardened systemd unit (systemd 252) -----------------------
# Runs the wrapper as litgui-tunnel, never root. Restart=on-failure
# honors the wrapper's exit semantics: nonzero -> retry (transient/
# network); exit 0 on SIGTERM -> stopped. A server revoke no longer
# exits (T72 D-1): the wrapper kills the tunnel, confirms the 401 and
# returns to idle, waiting for a new pairing code.
# T73: the AI runtime dir is writable but optional ("-": ignored when
# missing), and the AI token never outlives the service (ExecStopPost; a
# failed removal marks the unit failed).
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
ReadWritePaths=/var/lib/litgui-tunnel /var/lib/litgui-pair -/run/litgui-ai
ExecStopPost=/bin/sh -c 'rm -f /run/litgui-ai/token /run/litgui-ai/.token.*'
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
}

start_service() {
  if [ "${LITGUI_NO_START:-}" = 1 ]; then
    echo "litgui-tunnel service left stopped and disabled (LITGUI_NO_START)"
    return 0
  fi
  systemctl enable litgui-tunnel.service
  systemctl start litgui-tunnel.service
  echo "litgui-tunnel service enabled + started"
}

# -- 6. Linking hour ------------------------------------------------
# The player's page takes a pairing code only for a while (link-window.js):
# here for an hour from now, in this boot's uptime, so a reboot ends it.
open_linking() {
  read -r up rest < /proc/uptime
  tmp="$(mktemp "$CONF_DIR/.link-open.XXXXXX")"
  printf '%s %s\n' "$(cat "$BOOT_ID_FILE")" "$((${up%.*} + 3600))" > "$tmp"
  chmod 0644 "$tmp"
  mv -f "$tmp" "$LINK_OPEN_FILE"
}

main() {
  echo "Installing LitGUI"
  PLUGIN_DIR="$(script_dir "$0")" ||
    die "cannot find install.sh's own directory -- run it by its path, not from stdin or a symlink"
  cd "$PLUGIN_DIR" || exit 1
  stop_service
  purge_secrets
  setup_user
  setup_key
  setup_api_base
  setup_wrapper
  setup_pair_dir
  setup_ai_runtime
  setup_unit
  open_linking
  start_service
  # -- 7. Completion marker -----------------------------------------
  echo "plugininstallend"
}

[ "${LITGUI_INSTALL_LIB:-}" = 1 ] || main "$@"
