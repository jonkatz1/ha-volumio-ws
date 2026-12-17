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
#
# Volumio watches stdout for the "plugininstallend" marker; the unit
# stub hard-stops before it so an incomplete installer never reports
# success.

set -e

echo "Installing LitGUI"

PLUGIN_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$PLUGIN_DIR" || exit 1

# -- 1. Unprivileged tunnel user --------------------------------
# cloudflared needs root to INSTALL, never to RUN. It runs as this
# no-login system user. Idempotent. Absolute paths -- root's PATH may
# omit /usr/sbin on some variants.
TUNNEL_USER="litgui-tunnel"
NOLOGIN_SHELL="/usr/sbin/nologin"
[ -x "$NOLOGIN_SHELL" ] || NOLOGIN_SHELL="/bin/false"
if id "$TUNNEL_USER" >/dev/null 2>&1; then
  echo "User $TUNNEL_USER already exists, skipping"
else
  echo "Creating system user $TUNNEL_USER..."
  /usr/sbin/useradd --system --no-create-home --shell "$NOLOGIN_SHELL" "$TUNNEL_USER"
fi

# -- 2. Device Ed25519 keypair (Model B identity) ---------------
# litgui-tunnel holds the private key; the cloud stores only the public
# key (registered by the SERVICE at launch, not here). Amendment 2:
# key 0600 in a 0700 dir, both litgui-tunnel-owned, on a root-owned
# ancestor (/var/lib -- persistent, overlay upperdir=/mnt/ext) so
# volumio cannot traverse, rename, or substitute. Generated ONLY if
# absent -- regenerating orphans a bound identity. Survives plugin
# uninstall/reinstall. Perms re-asserted every run.
KEY_DIR="/var/lib/litgui-tunnel"
KEY_FILE="$KEY_DIR/device.key"
mkdir -p "$KEY_DIR"
if [ ! -f "$KEY_FILE" ]; then
  echo "Generating device Ed25519 keypair..."
  openssl genpkey -algorithm ed25519 -out "$KEY_FILE"
else
  echo "Device key already present, preserving bound identity"
fi
chown "$TUNNEL_USER:$TUNNEL_USER" "$KEY_DIR" "$KEY_FILE"
chmod 0700 "$KEY_DIR"
chmod 0600 "$KEY_FILE"

# -- 3. API base (root-owned; service never reads volumio paths) --
# The SERVICE reads its API base from this root-owned file -- a
# volumio-writable source (config.json) would let a compromised
# volumio point the service at a hostile API. Install-time override:
# a one-line 'api-base' file dropped next to the plugin before
# install, read ONCE here as root (install-time trust, same as this
# script). Absent -> prod default. Re-asserted every install.
API_BASE_FILE="$KEY_DIR/api-base"
DEFAULT_API_BASE="https://litgui.com"
OVERRIDE_FILE="$PLUGIN_DIR/api-base"
if [ -f "$OVERRIDE_FILE" ]; then
  API_BASE="$(head -c 200 "$OVERRIDE_FILE" | tr -d '[:space:]')"
  echo "Using API base override: $API_BASE"
else
  API_BASE="$DEFAULT_API_BASE"
fi
printf '%s\n' "$API_BASE" > "$API_BASE_FILE"
chown root:root "$API_BASE_FILE"
chmod 0644 "$API_BASE_FILE"

# -- 4. Tunnel wrapper (root-owned launcher) ---------------------
# The unit's ExecStart. Root-owned in a root-owned dir: its pinned
# cloudflared version+sha256 are tamper-proof. The wrapper (running
# as litgui-tunnel) self-heals the binary into $KEY_DIR/bin -- no
# network needed at install.
WRAPPER_SRC="$PLUGIN_DIR/litgui-tunnel-wrapper.sh"
WRAPPER_DST="/usr/local/sbin/litgui-tunnel-wrapper"
if [ ! -f "$WRAPPER_SRC" ]; then
  echo "ERROR: litgui-tunnel-wrapper.sh missing from plugin package" >&2
  exit 1
fi
cp "$WRAPPER_SRC" "$WRAPPER_DST"
chown root:root "$WRAPPER_DST"
chmod 0755 "$WRAPPER_DST"
echo "Tunnel wrapper placed at $WRAPPER_DST"

# -- 4b. Pairing drop dir -----------------------------------------
# volumio's /api/pair writes the code file here; the SERVICE consumes
# and deletes it (claim is signed in service context -- volumio never
# touches the key). Owner volumio (writes), group litgui-tunnel
# (deletes), 0775.
PAIR_DIR="/var/lib/litgui-pair"
mkdir -p "$PAIR_DIR"
chown volumio:litgui-tunnel "$PAIR_DIR"
chmod 0775 "$PAIR_DIR"

# -- 5. Hardened systemd unit (systemd 252) -----------------------
# Runs the wrapper as litgui-tunnel, never root. Restart=on-failure
# honors the wrapper's exit semantics: nonzero -> retry (transient/
# network); exit 0 on SIGTERM -> stopped. A server revoke no longer
# exits (T72 D-1): the wrapper kills the tunnel, confirms the 401 and
# returns to idle, waiting for a new pairing code.
UNIT_FILE="/etc/systemd/system/litgui-tunnel.service"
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

# -- 6. Completion marker -----------------------------------------
echo "plugininstallend"
