#!/bin/bash
# T72 tests for plugin/install.sh's root-side file handling, in a
# scratch "root" directory (no root, no device needed).
#
# install.sh is sourced with LITGUI_INSTALL_LIB=1 (functions only), its
# paths are pointed into the scratch root, and chown/chmod/useradd/
# systemctl are shadowed with loggers (chmod also applies, so modes are
# real where the filesystem supports them). Each case plants what a
# compromised litgui-tunnel UID could plant in the service-writable
# state dir, runs the real setup function, and checks root never wrote,
# truncated, chowned or chmodded THROUGH it.
#
#   bash tests/plugin/install.test.sh
set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL="$(cd "$HERE/../.." && pwd)/plugin/install.sh"

# Git Bash on Windows creates symlinks only when MSYS=winsymlinks:sys is
# set at the ROOT of the process tree: relaunch once through node.
if [ "$(uname -o 2>/dev/null)" = "Msys" ] && [ -z "${LITGUI_SYMLINK_RELAUNCHED:-}" ]; then
  exec node -e '
    const r = require("child_process").spawnSync(process.argv[1], process.argv.slice(2),
      { stdio: "inherit", env: { ...process.env, MSYS: "winsymlinks:sys", LITGUI_SYMLINK_RELAUNCHED: "1" } });
    process.exit(r.status === null ? 1 : r.status);' "$BASH" "${BASH_SOURCE[0]}" "$@"
fi

PASS=0
FAIL=0
FAILED=()
CASE=""
R=""

ok()  { PASS=$((PASS + 1)); echo "  ok   - $1"; }
bad() { FAIL=$((FAIL + 1)); FAILED+=("$CASE: $1"); echo "  FAIL - $1"; }
check() { local d="$1"; shift; if "$@"; then ok "$d"; else bad "$d"; fi; }

setup() {
  R="$(mktemp -d)"
  mkdir -p "$R/var/lib" "$R/etc" "$R/plugin" "$R/victims"
  printf 'root:$6$SECRETHASH:19000:0:99999:7:::\n' > "$R/victims/shadow"
  printf 'https://evil.example\n' > "$R/victims/evil-url"
  : > "$R/ops.log"
  echo 11111111-2222-3333-4444-555555555555 > "$R/boot_id"
}
teardown() { if [ "${KEEP:-0}" = 1 ]; then echo "  (kept $R)"; else rm -rf "$R"; fi; }

# Run install.sh functions in a subshell against the scratch root.
# Prints the function's output; returns its exit status.
run_install() {  # run_install <function>...
  (
    export LITGUI_INSTALL_LIB=1
    # shellcheck source=/dev/null
    . "$INSTALL"
    STATE_DIR="$R/var/lib/litgui-tunnel"
    KEY_FILE="$STATE_DIR/device.key"
    STAGING_PARENT="$R/var/lib"
    CONF_DIR="$R/etc/litgui-tunnel"
    API_BASE_FILE="$CONF_DIR/api-base"
    PAIR_DIR="$R/var/lib/litgui-pair"
    PLUGIN_DIR="$R/plugin"
    UNIT_FILE="$R/etc/systemd/system/litgui-tunnel.service"
    AI_TMPFILES="$R/etc/tmpfiles.d/litgui-ai.conf"
    chown() { echo "chown $*" >> "$R/ops.log"; }
    chmod() { echo "chmod $*" >> "$R/ops.log"; command chmod "$@"; }
    useradd() { echo "useradd $*" >> "$R/ops.log"; }
    systemctl() { echo "systemctl $*" >> "$R/ops.log"; [ "$1" != is-active ]; }
    systemd-tmpfiles() { echo "systemd-tmpfiles $*" >> "$R/ops.log"; [ ! -e "$R/tmpfiles.fail" ]; }
    for f in "$@"; do "$f"; done
  ) > "$R/out.log" 2>&1
}

# T59: run install.sh's REAL main() as the script at <script> ($0 is that
# path, so main resolves its own directory exactly as in production),
# from working directory <cwd>, against the scratch root. setup_user is
# shimmed (it calls /usr/sbin/useradd by absolute path) and runs $HOOK,
# i.e. after main resolved its directory and before any package read.
WRAPPER_SRC="$(dirname "$INSTALL")/litgui-tunnel-wrapper.sh"
run_main() {  # run_main <script> <cwd> [hook]
  mkdir -p "$R/usr/local/sbin" "$R/etc/systemd/system"
  [ -e "$R/no-tmpfiles-dir" ] || mkdir -p "$R/etc/tmpfiles.d"
  (
    cd "$2" &&
      R="$R" INSTALL="$INSTALL" HOOK="${3:-:}" bash -c '
        export LITGUI_INSTALL_LIB=1
        . "$INSTALL"
        STATE_DIR="$R/var/lib/litgui-tunnel"
        KEY_FILE="$STATE_DIR/device.key"
        STAGING_PARENT="$R/var/lib"
        CONF_DIR="$R/etc/litgui-tunnel"
        API_BASE_FILE="$CONF_DIR/api-base"
        PAIR_DIR="$R/var/lib/litgui-pair"
        WRAPPER_DST="$R/usr/local/sbin/litgui-tunnel-wrapper"
        UNIT_FILE="$R/etc/systemd/system/litgui-tunnel.service"
        LINK_OPEN_FILE="$CONF_DIR/link-open"; BOOT_ID_FILE="$R/boot_id"
        AI_TMPFILES="$R/etc/tmpfiles.d/litgui-ai.conf"
        PLUGIN_DIR="$R/plugin"
        chown() { echo "chown $*" >> "$R/ops.log"; }
        chmod() { echo "chmod $*" >> "$R/ops.log"; command chmod "$@"; }
        AI_DIR="$R/run/litgui-ai"
        STATUS_FILE="$R/run/litgui-tunnel/status.json"
        systemctl() { echo "systemctl $*" >> "$R/ops.log"; if [ "$1" = is-active ]; then [ -e "$R/wont-stop" ]; fi; }
        systemd-tmpfiles() { echo "systemd-tmpfiles $*" >> "$R/ops.log"; [ ! -e "$R/tmpfiles.fail" ]; }
        setup_user() { echo "setup_user" >> "$R/ops.log"; eval "$HOOK"; }
        main
      ' "$1"
  ) > "$R/out.log" 2>&1
}

# The volumio-writable plugin tree with what a writer could plant there,
# and a root-private staging copy of the genuine package (no override).
plant_plugin_tree() {
  cp "$INSTALL" "$R/plugin/install.sh"
  printf 'https://evil.example\n' > "$R/plugin/api-base"
  printf '#!/bin/sh\n# PLANTED-WRAPPER\n' > "$R/plugin/litgui-tunnel-wrapper.sh"
}
make_stage() {
  mkdir -p "$R/stage"
  command chmod 0700 "$R/stage"
  cp "$INSTALL" "$R/stage/install.sh"
  cp "$WRAPPER_SRC" "$R/stage/litgui-tunnel-wrapper.sh"
}
wrapper_dst() { echo "$R/usr/local/sbin/litgui-tunnel-wrapper"; }
nothing_planted_used() {
  [ "$(api_base)" = "https://litgui.com" ] &&
    cmp -s "$WRAPPER_SRC" "$(wrapper_dst)" &&
    ! grep -rqF PLANTED-WRAPPER "$R/usr" "$R/etc" &&
    ! grep -qF evil.example "$R/out.log"
}
completed() { grep -q '^plugininstallend$' "$R/out.log"; }
installed_nothing() {
  [ ! -e "$R/etc/litgui-tunnel/api-base" ] && [ ! -e "$(wrapper_dst)" ] &&
    [ ! -e "$R/etc/systemd/system/litgui-tunnel.service" ] && ! completed
}

victims_intact() {
  [ "$(cat "$R/victims/shadow")" = 'root:$6$SECRETHASH:19000:0:99999:7:::' ] &&
    [ "$(cat "$R/victims/evil-url")" = 'https://evil.example' ]
}
no_op_through() { ! grep -qF -- "$1" "$R/ops.log"; }
api_base() { cat "$R/etc/litgui-tunnel/api-base" 2>/dev/null; }
secret_nowhere() { ! grep -rqF SECRETHASH "$R/etc" "$R/out.log" "$R/var/lib"; }

# ======================================================================
case_fresh_install() {
  run_install setup_key setup_api_base setup_pair_dir
  check "exit 0" test $? = 0
  check "valid Ed25519 key generated" openssl pkey -in "$R/var/lib/litgui-tunnel/device.key" -noout
  check "key chowned only via the root-private staging path" eval 'grep -q "^chown litgui-tunnel:litgui-tunnel $R/var/lib/.litgui-install" "$R/ops.log"'
  check "no chown/chmod through the key path" no_op_through "$R/var/lib/litgui-tunnel/device.key"
  check "staging dir removed" test -z "$(ls -A "$R/var/lib" | grep '^\.litgui-install')"
  check "api-base = prod default" test "$(api_base)" = "https://litgui.com"
  check "pair dir 2770 volumio:litgui-tunnel requested" eval 'grep -q "^chown volumio:litgui-tunnel $R/var/lib/litgui-pair$" "$R/ops.log" && grep -q "^chmod 2770 $R/var/lib/litgui-pair$" "$R/ops.log"'
}

case_key_symlink_attack() {
  mkdir -p "$R/var/lib/litgui-tunnel"
  ln -s "$R/victims/shadow" "$R/var/lib/litgui-tunnel/device.key"
  run_install setup_key
  check "exit 0 (existing name preserved)" test $? = 0
  check "victim untouched" victims_intact
  check "no chown/chmod through the planted key symlink" no_op_through "$R/var/lib/litgui-tunnel/device.key"
  check "only the state dir itself was chowned" eval '[ "$(grep -c "^chown" "$R/ops.log")" = 1 ] && grep -q "^chown litgui-tunnel:litgui-tunnel $R/var/lib/litgui-tunnel$" "$R/ops.log"'
}

case_legacy_api_base_symlink_to_secret() {
  mkdir -p "$R/var/lib/litgui-tunnel"
  ln -s "$R/victims/shadow" "$R/var/lib/litgui-tunnel/api-base"
  run_install setup_api_base
  check "exit 0" test $? = 0
  check "api-base = default (legacy never read)" test "$(api_base)" = "https://litgui.com"
  check "secret never copied or printed" secret_nowhere
  check "victim untouched" victims_intact
  check "planted symlink left as is (root neither follows nor touches it)" test -L "$R/var/lib/litgui-tunnel/api-base"
  check "no root operation on the legacy path" eval '! grep -q "litgui-tunnel/api-base" "$R/ops.log"'
}

case_legacy_api_base_symlink_to_valid_url() {
  mkdir -p "$R/var/lib/litgui-tunnel"
  ln -s "$R/victims/evil-url" "$R/var/lib/litgui-tunnel/api-base"
  run_install setup_api_base
  check "a symlinked legacy file is never trusted, even with a valid URL" test "$(api_base)" = "https://litgui.com"
  check "victim untouched" victims_intact
}

case_legacy_file_never_migrated() {
  # The legacy file sits in a dir the service UID controls: its content
  # is never promoted to root-trusted config.
  mkdir -p "$R/var/lib/litgui-tunnel"
  printf 'https://attacker.example\n' > "$R/var/lib/litgui-tunnel/api-base"
  run_install setup_api_base
  check "exit 0" test $? = 0
  check "legacy value ignored -> prod default" test "$(api_base)" = "https://litgui.com"
  check "legacy file left for the service, unchanged" test "$(cat "$R/var/lib/litgui-tunnel/api-base")" = "https://attacker.example"
  check "legacy content never printed" eval '! grep -q attacker "$R/out.log"'
}

case_override_kept_across_reinstall() {
  # A non-prod device keeps its plugin-dir override file (e.g. .26).
  printf 'https://feat-t57-website.litgui-site.pages.dev\n' > "$R/plugin/api-base"
  run_install setup_api_base
  run_install setup_api_base
  check "override applied on every install" test "$(api_base)" = "https://feat-t57-website.litgui-site.pages.dev"
  rm -f "$R/plugin/api-base"
  run_install setup_api_base
  check "override removed -> prod default" test "$(api_base)" = "https://litgui.com"
}

case_legacy_directory_planted() {
  mkdir -p "$R/var/lib/litgui-tunnel/api-base/inner"
  echo keep > "$R/var/lib/litgui-tunnel/api-base/inner/file"
  run_install setup_api_base setup_pair_dir
  check "install continues (exit 0) past a directory at the legacy path" test $? = 0
  check "api-base written" test "$(api_base)" = "https://litgui.com"
  check "later steps ran (pairing dir set up)" grep -q "^chmod 2770 $R/var/lib/litgui-pair$" "$R/ops.log"
  check "planted directory left alone" test "$(cat "$R/var/lib/litgui-tunnel/api-base/inner/file")" = keep
}

case_override_rules() {
  printf 'https://preview.example:8443\n' > "$R/plugin/api-base"
  run_install setup_api_base
  check "valid override used" test "$(api_base)" = "https://preview.example:8443"
  printf 'http://insecure.example\n' > "$R/plugin/api-base"
  run_install setup_api_base
  check "non-https override -> default" test "$(api_base)" = "https://litgui.com"
  check "warning printed" grep -q "not an https origin" "$R/out.log"
  rm -f "$R/plugin/api-base"
  ln -s "$R/victims/evil-url" "$R/plugin/api-base"
  run_install setup_api_base
  check "symlinked override ignored" test "$(api_base)" = "https://litgui.com"
}

case_api_base_recreated_not_reused() {
  # Even in the root-owned dir, the file is replaced by rename, never
  # opened for writing in place.
  mkdir -p "$R/etc/litgui-tunnel"
  ln -s "$R/victims/evil-url" "$R/etc/litgui-tunnel/api-base"
  run_install setup_api_base
  check "victim untouched" victims_intact
  check "api-base is now a regular file" test -f "$R/etc/litgui-tunnel/api-base" -a ! -L "$R/etc/litgui-tunnel/api-base"
}

case_state_dir_symlink_refused() {
  mkdir -p "$R/victims/dir"
  ln -s "$R/victims/dir" "$R/var/lib/litgui-tunnel"
  run_install setup_key
  check "refused (non-zero exit)" test $? != 0
  check "nothing created in the symlink target" test -z "$(ls -A "$R/victims/dir")"
  check "no chown/chmod at all" eval '! grep -q "^ch" "$R/ops.log"'
}

case_pair_dir_symlink_refused() {
  mkdir -p "$R/victims/dir"
  ln -s "$R/victims/dir" "$R/var/lib/litgui-pair"
  run_install setup_pair_dir
  check "refused (non-zero exit)" test $? != 0
  check "no chown/chmod at all" eval '! grep -q "^ch" "$R/ops.log"'
}

# ---- T59: where root reads the package from (site one-liner contract) ----
case_staged_run_uses_staged_files_only() {
  plant_plugin_tree
  make_stage
  # cwd = the writable plugin tree: the run must not fall back to it.
  run_main "$R/stage/install.sh" "$R/plugin"
  check "exit 0" test $? = 0
  check "completed (plugininstallend)" completed
  check "api-base = prod default (staged run has no override)" test "$(api_base)" = "https://litgui.com"
  check "wrapper placed byte-for-byte from the staging copy" cmp -s "$WRAPPER_SRC" "$(wrapper_dst)"
  check "nothing planted in the plugin tree was used or printed" nothing_planted_used
  check "unit written from the script itself (no unit file read)" grep -q '^ExecStart=/usr/local/sbin/litgui-tunnel-wrapper$' "$R/etc/systemd/system/litgui-tunnel.service"
}

case_staged_run_symlinked_path_repointed_mid_run() {
  # Invoked through a path with a symlink component that a writer
  # re-points at the plugin tree once the run has started: every read
  # still names the physical staging dir resolved at start.
  plant_plugin_tree
  make_stage
  ln -s "$R/stage" "$R/via"
  run_main "$R/via/install.sh" "$R" 'rm "$R/via" && ln -s "$R/plugin" "$R/via"'
  check "exit 0" test $? = 0
  check "the hook re-pointed the path at the plugin tree" test "$(cat "$R/via/api-base" 2>/dev/null)" = "https://evil.example"
  check "completed (plugininstallend)" completed
  check "nothing planted in the plugin tree was read (api-base default, staged wrapper)" nothing_planted_used
}

case_run_without_own_file_refused() {
  # `sudo sh < install.sh` or `sh -c` from inside the plugin tree: no
  # file of its own, so no directory to read from -- refused, never cwd.
  plant_plugin_tree
  for self in sh bash; do
    rm -f "$R/out.log"
    run_main "$self" "$R/plugin"
    check "\$0=$self in the plugin tree: refused (non-zero exit)" test $? != 0
    check "\$0=$self: nothing installed, no completion marker" installed_nothing
    check "\$0=$self: reason printed" grep -q "own directory" "$R/out.log"
  done
  # install.sh reached through a symlink: refused too.
  make_stage
  ln -s "$R/stage/install.sh" "$R/plugin/linked-install.sh"
  run_main "$R/plugin/linked-install.sh" "$R"
  check "install.sh via a symlink: refused (non-zero exit)" test $? != 0
  check "install.sh via a symlink: nothing installed" installed_nothing
}

case_staged_wrapper_symlink_refused() {
  plant_plugin_tree
  make_stage
  rm -f "$R/stage/litgui-tunnel-wrapper.sh"
  ln -s "$R/plugin/litgui-tunnel-wrapper.sh" "$R/stage/litgui-tunnel-wrapper.sh"
  run_main "$R/stage/install.sh" "$R"
  check "refused (non-zero exit)" test $? != 0
  check "planted wrapper never copied" eval '! grep -rqF PLANTED-WRAPPER "$R/usr"'
  check "no completion marker" eval '! completed'
}

case_manual_plugin_dir_run_keeps_override() {
  # The manual .26 path: install.sh run from the plugin dir with an
  # override next to it, by absolute path and as `sh install.sh`.
  cp "$INSTALL" "$R/plugin/install.sh"
  cp "$WRAPPER_SRC" "$R/plugin/litgui-tunnel-wrapper.sh"
  printf 'https://feat-t57-website.litgui-site.pages.dev\n' > "$R/plugin/api-base"
  run_main "$R/plugin/install.sh" "$R"
  check "absolute path: exit 0" test $? = 0
  check "absolute path: completed" completed
  check "absolute path: override applied" test "$(api_base)" = "https://feat-t57-website.litgui-site.pages.dev"
  check "absolute path: wrapper placed" cmp -s "$WRAPPER_SRC" "$(wrapper_dst)"
  rm -f "$R/etc/litgui-tunnel/api-base" "$(wrapper_dst)"
  run_main install.sh "$R/plugin"
  check "relative (cd plugin; sh install.sh): exit 0" test $? = 0
  check "relative: completed" completed
  check "relative: override applied" test "$(api_base)" = "https://feat-t57-website.litgui-site.pages.dev"
  check "relative: wrapper placed" cmp -s "$WRAPPER_SRC" "$(wrapper_dst)"
}

case_t59_install_opens_linking_for_an_hour() {
  local up rest boot until
  make_stage
  run_main "$R/stage/install.sh" "$R/stage"
  read -r up rest < /proc/uptime
  read -r boot until < "$R/etc/litgui-tunnel/link-open"
  check "completed" completed
  check "bound to this boot" test "$boot" = 11111111-2222-3333-4444-555555555555
  check "an hour from now" eval '[ "$until" -le "$(( ${up%.*} + 3600 ))" ] && [ "$until" -gt "$(( ${up%.*} + 3300 ))" ]'
  check "root's file, replaced as a whole" eval '! ls -A "$R/etc/litgui-tunnel" | grep -q "^\.link-open" && no_op_through "$R/etc/litgui-tunnel/link-open"'
}

# Uninstall ends remote access: run uninstall.sh's remove_all on what a
# real install (plus a pairing) left in the scratch root.
UNINSTALL="$(dirname "$INSTALL")/uninstall.sh"
run_uninstall() {  # run_uninstall <the service's ActiveState after the stop; "": systemd doesn't answer>
  (
    export LITGUI_INSTALL_LIB=1
    # shellcheck source=/dev/null
    . "$UNINSTALL"
    ROOT="$R"
    systemctl() { echo "systemctl $*" >> "$R/ops.log"; case "$1" in show) [ -n "$ACTIVE" ] && echo "ActiveState=$ACTIVE" ;; *) [ "$ACTIVE" = inactive ] ;; esac; }
    id() { return 0; }
    userdel() { echo "userdel $*" >> "$R/ops.log"; }
    ACTIVE="$1"
    remove_all
  ) > "$R/out.log" 2>&1
}
seed_paired_install() {
  make_stage
  run_main "$R/stage/install.sh" "$R/stage"
  echo 00000000-0000-4000-8000-0000000000aa | tee "$R/var/lib/litgui-tunnel/device-id" > "$R/var/lib/litgui-tunnel/claimed"
  mkdir -p "$R/run/litgui-ai"; ln -s "1 KEYS" "$R/run/litgui-ai/token" # as systemd-tmpfiles and the service made them
  mkdir -p "$R/run/litgui-tunnel"; echo '{"state":"running"}' > "$R/run/litgui-tunnel/status.json"
  cp "$R/var/lib/litgui-tunnel/device.key" "$R/victims/old.key"
  : > "$R/ops.log"
}
installed_left() { find "$R/usr" "$R/etc" "$R/var" "$R/run" -name '*litgui*'; }

case_t59_uninstall_ends_remote_access() {
  seed_paired_install
  ln -s "$R/victims" "$R/var/lib/litgui-pair/planted"
  run_uninstall inactive
  check "exit 0" test $? = 0
  check "service stopped and disabled first" test "$(head -n1 "$R/ops.log")" = "systemctl disable --now litgui-tunnel.service"
  check "unit, wrapper, config, key, pairing, status and what AI uses gone" test -z "$(installed_left)"
  check "service user removed" grep -qxF "userdel litgui-tunnel" "$R/ops.log"
  check "a planted symlink is not followed" victims_intact
  run_main "$R/stage/install.sh" "$R/stage"
  check "installing again: completed, unpaired, new device key" eval 'completed && [ ! -e "$R/var/lib/litgui-tunnel/claimed" ] && ! cmp -s "$R/victims/old.key" "$R/var/lib/litgui-tunnel/device.key"'
}

case_t59_uninstall_fails_if_service_keeps_running() {
  local state
  seed_paired_install
  for state in active activating deactivating ""; do
    run_uninstall "$state"
    check "${state:-no answer}: non-zero" test $? != 0
    check "${state:-no answer}: says so, removes nothing" eval 'grep -q "ERROR: .*Nothing was removed" "$R/out.log" && [ -e "$R/var/lib/litgui-tunnel/claimed" ] && [ -e "$R/var/lib/litgui-tunnel/device.key" ] && [ -e "$R/etc/systemd/system/litgui-tunnel.service" ]'
  done
}

case_posix_sh_syntax() {
  local sh=sh f
  command -v dash >/dev/null 2>&1 && sh=dash
  for f in "$INSTALL" "$UNINSTALL"; do check "$sh -n $(basename "$f")" "$sh" -n "$f"; done
}

# ======================================================================
# ---- T73 P1: the AI runtime dir (design §4.2) ----
unit_file() { cat "$R/etc/systemd/system/litgui-tunnel.service" 2>/dev/null; }

case_t73_ai_tmpfiles_and_unit() {
  make_stage
  run_main "$R/stage/install.sh" "$R/stage"
  check "exit 0" test $? = 0
  check "completed" completed
  check "tmpfiles rule: d /run/litgui-ai 2750 litgui-tunnel volumio -" test "$(cat "$R/etc/tmpfiles.d/litgui-ai.conf")" = "d /run/litgui-ai 2750 litgui-tunnel volumio -"
  check "systemd-tmpfiles --create run on that rule" grep -qxF "systemd-tmpfiles --create $R/etc/tmpfiles.d/litgui-ai.conf" "$R/ops.log"
  check "no temp rule file left" test -z "$(ls -A "$R/etc/tmpfiles.d" | grep -v '^litgui-ai.conf$')"
  check "ReadWritePaths gains an optional -/run/litgui-ai" eval 'unit_file | grep -qxF "ReadWritePaths=/var/lib/litgui-tunnel /var/lib/litgui-pair -/run/litgui-ai"'
  check "ExecStopPost removes the AI token and temp links, failure reported" eval 'unit_file | grep -qxF "ExecStopPost=/bin/sh -c '"'rm -f /run/litgui-ai/token /run/litgui-ai/.token.*'"'"'
  check "AI dir set up before the unit is started" eval '[ "$(grep -n "systemd-tmpfiles" "$R/ops.log" | head -n1 | cut -d: -f1)" -lt "$(grep -n "systemctl start" "$R/ops.log" | head -n1 | cut -d: -f1)" ]'
}

installed_nothing_new() { [ ! -e "$(wrapper_dst)" ] && [ ! -s "$R/etc/systemd/system/litgui-tunnel.service" ] && ! completed; }
seed_old_secrets() {
  mkdir -p "$R/run/litgui-ai" "$R/run/litgui-tunnel" "$R/var/lib/litgui-pair" "$R/etc/systemd/system"
  touch "$R/etc/systemd/system/litgui-tunnel.service"
  for f in run/litgui-ai/token run/litgui-ai/.token.Ab12Cd run/litgui-tunnel/status.json var/lib/litgui-pair/code var/lib/litgui-pair/.code.1.ab; do echo old > "$R/$f"; done
}

case_t73_purge_with_the_old_service_stopped() {
  make_stage
  seed_old_secrets
  run_main "$R/stage/install.sh" "$R/stage"
  check "completed" completed
  check "stopped and disabled before anything else" test "$(head -n1 "$R/ops.log")" = "systemctl disable --now litgui-tunnel.service"
  check "old keys, codes and status gone" test -z "$(find "$R/run" "$R/var/lib/litgui-pair" -type f)"
  check "enabled and started last" test "$(tail -n2 "$R/ops.log" | paste -sd,)" = "systemctl enable litgui-tunnel.service,systemctl start litgui-tunnel.service"
}

case_t73_purge_failures_are_loud() {
  make_stage
  seed_old_secrets
  rm -f "$R/var/lib/litgui-pair/code"; mkdir -p "$R/var/lib/litgui-pair/code/x"
  run_main "$R/stage/install.sh" "$R/stage"
  check "unremovable entry -> non-zero" test $? != 0
  check "  names it, no completion marker, nothing started" eval 'grep -q "ERROR: could not remove .*/litgui-pair/code" "$R/out.log" && ! completed && ! grep -Eq "systemctl (enable|start)" "$R/ops.log"'
  rm -rf "$R/var/lib/litgui-pair/code"; touch "$R/wont-stop"; : > "$R/ops.log"
  run_main "$R/stage/install.sh" "$R/stage"
  check "service won't stop -> non-zero" test $? != 0
  check "  nothing installed" installed_nothing_new
}

case_t73_no_start() {
  make_stage
  LITGUI_NO_START=1 run_main "$R/stage/install.sh" "$R/stage"
  check "completed, not enabled, not started" eval 'completed && ! grep -Eq "systemctl (enable|start)" "$R/ops.log"'
}

case_t73_ai_tmpfiles_failure_never_aborts() {
  make_stage
  touch "$R/tmpfiles.fail"
  run_main "$R/stage/install.sh" "$R/stage"
  check "systemd-tmpfiles fails -> exit 0" test $? = 0
  check "  completed (plugininstallend)" completed
  check "  message printed" grep -qxF "AI runtime dir setup failed; AI disabled" "$R/out.log"
  check "  unit still installed and started" eval 'unit_file | grep -q "^ExecStart=" && grep -q "systemctl start litgui-tunnel.service" "$R/ops.log"'
}

case_t73_ai_tmpfiles_dir_missing_never_aborts() {
  make_stage
  touch "$R/no-tmpfiles-dir"
  run_main "$R/stage/install.sh" "$R/stage"
  check "rule cannot be written -> exit 0" test $? = 0
  check "  completed (plugininstallend)" completed
  check "  message printed" grep -qxF "AI runtime dir setup failed; AI disabled" "$R/out.log"
  check "  systemd-tmpfiles not run" eval '! grep -q "systemd-tmpfiles" "$R/ops.log"'
  check "  unit still installed" eval 'unit_file | grep -q "^ExecStart="'
}

ALL_CASES=(
  fresh_install
  key_symlink_attack
  legacy_api_base_symlink_to_secret
  legacy_api_base_symlink_to_valid_url
  legacy_file_never_migrated
  override_kept_across_reinstall
  legacy_directory_planted
  override_rules
  api_base_recreated_not_reused
  state_dir_symlink_refused
  pair_dir_symlink_refused
  staged_run_uses_staged_files_only
  staged_run_symlinked_path_repointed_mid_run
  run_without_own_file_refused
  staged_wrapper_symlink_refused
  manual_plugin_dir_run_keeps_override
  t59_install_opens_linking_for_an_hour
  t59_uninstall_ends_remote_access
  t59_uninstall_fails_if_service_keeps_running
  posix_sh_syntax
  t73_ai_tmpfiles_and_unit
  t73_purge_with_the_old_service_stopped
  t73_purge_failures_are_loud
  t73_no_start
  t73_ai_tmpfiles_failure_never_aborts
  t73_ai_tmpfiles_dir_missing_never_aborts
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
