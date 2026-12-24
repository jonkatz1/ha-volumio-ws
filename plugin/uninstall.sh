#!/bin/sh
# LitGUI plugin uninstall hook. Volumio runs it as root when the plugin is
# uninstalled, never on an update.
#
# Remote access ends with the plugin: the tunnel service is stopped and
# everything install.sh added outside the plugin directory is removed,
# this player's device key and pairing included. A later install starts
# unpaired. (The player stays listed on the dashboard of the account it
# was paired with until it is removed there.) This is also how an owner
# takes back a player that somebody else paired.
#
# Volumio removes the plugin directory after this script. If the service
# can't be stopped the script fails, and Volumio reports the uninstall as
# failed instead of leaving remote access on unnoticed.
#
# LITGUI_INSTALL_LIB=1 defines the function and does nothing else
# (tests/plugin/install.test.sh).

ROOT=""

remove_all() {
  systemctl disable --now litgui-tunnel.service 2>/dev/null
  if systemctl is-active --quiet litgui-tunnel.service; then
    echo "ERROR: could not stop the LitGUI remote access service" >&2
    return 1
  fi
  # Every parent is root-owned, and rm -r follows no symlink.
  rm -rf -- "$ROOT/etc/systemd/system/litgui-tunnel.service" \
    "$ROOT/usr/local/sbin/litgui-tunnel-wrapper" \
    "$ROOT/etc/litgui-tunnel" \
    "$ROOT/var/lib/litgui-tunnel" \
    "$ROOT/var/lib/litgui-pair" \
    "$ROOT/run/litgui-tunnel" || return 1
  systemctl daemon-reload
  if id litgui-tunnel >/dev/null 2>&1; then userdel litgui-tunnel; fi
  return 0
}

if [ "${LITGUI_INSTALL_LIB:-}" != 1 ]; then
  echo "Uninstalling LitGUI"
  PATH="/usr/sbin:/sbin:$PATH"
  remove_all
fi
