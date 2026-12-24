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
    chown() { echo "chown $*" >> "$R/ops.log"; }
    chmod() { echo "chmod $*" >> "$R/ops.log"; command chmod "$@"; }
    useradd() { echo "useradd $*" >> "$R/ops.log"; }
    systemctl() { echo "systemctl $*" >> "$R/ops.log"; }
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
        LINK_DST="$R/usr/local/sbin/litgui-link"
        UNIT_FILE="$R/etc/systemd/system/litgui-tunnel.service"
        PLUGIN_DIR="$R/plugin"
        STATUS_FILE="$R/run/litgui-tunnel/status.json"
        chown() { echo "chown $*" >> "$R/ops.log"; }
        chmod() { echo "chmod $*" >> "$R/ops.log"; command chmod "$@"; }
        sleep() { :; }
        # The customer: one line of $R/answers per question; no file = no terminal.
        has_terminal() { [ -e "$R/answers" ]; }
        read_answer() { IFS= read -r ANSWER < "$R/answers"; sed -i 1d "$R/answers"; }
        # The service, once started: takes the drop; GOOD... is a valid code, SLOW... gets no answer.
        systemctl() {
          echo "systemctl $*" >> "$R/ops.log"
          [ "$1" = start ] || return 0
          drop="$R/var/lib/litgui-pair/code"
          [ -f "$drop" ] || return 0
          cat "$drop" >> "$R/drops.log"
          ls "$R/var/lib/litgui-tunnel" >> "$R/drops.log"
          case "$(tail -n1 "$drop")" in
            GOOD*) head -n1 "$drop" | cut -d" " -f2 > "$R/var/lib/litgui-tunnel/api-origin"; echo new-id > "$R/var/lib/litgui-tunnel/claimed" ;;
            HANG*) kill -TERM $$ ;;
            SLOW*) mkdir -p "$R/run/litgui-tunnel"; echo "{\"state\":\"starting\"}" > "$STATUS_FILE" ;;
            *) mkdir -p "$R/run/litgui-tunnel"; echo "{\"state\":\"error\",\"detail\":\"claim failed HTTP 400\"}" > "$STATUS_FILE" ;;
          esac
          rm -f "$drop"
        }
        setup_user() { echo "setup_user" >> "$R/ops.log"; eval "$HOOK"; }
        if [ -n "${LINK_ONLY:-}" ]; then PLUGIN_DIR=""; link_player; else main; fi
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
  check "pair dir 2770 root:litgui-tunnel requested" eval 'grep -q "^chown root:litgui-tunnel $R/var/lib/litgui-pair$" "$R/ops.log" && grep -q "^chmod 2770 $R/var/lib/litgui-pair$" "$R/ops.log"'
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

# Linking the player: asked in the installer's terminal, by root.
answers() {  # answers <line>... (none: no terminal)
  rm -f "$R/answers" "$R/drops.log"; : > "$R/ops.log"
  if [ "$#" -gt 0 ]; then printf '%s\n' "$@" > "$R/answers"; fi
}
installer() { answers "$@"; run_main "$R/stage/install.sh" "$R/stage"; }
link_command() { answers "$@"; LINK_ONLY=1 run_main "$R/stage/install.sh" "$R/stage"; }
said() { grep -qF -- "$1" "$R/out.log"; }
OLD_ID=0b6f6a0e-3c1a-4c8e-9a43-0d6a1f0c2b11
seed_link() {
  local s="$R/var/lib/litgui-tunnel"
  echo "$OLD_ID" | tee "$s/device-id" > "$s/claimed"
  echo "${1:-https://litgui.com}" > "$s/api-origin"
  : > "$s/has-fetched"; echo "$OLD_ID storestorestorestore" > "$s/store"
  mkdir -p "$R/run/litgui-tunnel"
  printf '{"state":"running","detail":"tunnel healthy","deviceId":"%s","name":"Den","origin":"https://litgui.com"}\n' "$OLD_ID" > "$R/run/litgui-tunnel/status.json"
}
old_link_intact() {
  local s="$R/var/lib/litgui-tunnel"
  [ "$(cat "$s/claimed")" = "$OLD_ID" ] && [ "$(cat "$s/device-id")" = "$OLD_ID" ] && [ -e "$s/has-fetched" ] && [ -e "$s/store" ]
}
nothing_left() { [ -z "$(ls -A "$R/var/lib/litgui-pair")" ] && ! ls -A "$R/var/lib" | grep -q '^\.litgui'; }
started_last() { [ "$(grep systemctl "$R/ops.log" | tail -n1)" = "systemctl start litgui-tunnel.service" ]; }

case_t59_link_asked_only_with_a_terminal() {
  make_stage
  installer
  check "no terminal: completed, not asked, says how to link later" eval 'completed && ! said "Pairing code:" && said "Not linked. To link later, run this on the player: sudo litgui-link"'
  installer ""
  check "Enter: completed, nothing dropped, says how to link later" eval 'completed && [ ! -e "$R/drops.log" ] && said "sudo litgui-link"'
  check "the command is in place" cmp -s "$INSTALL" "$R/usr/local/sbin/litgui-link"
}

case_t59_link_with_a_code() {
  make_stage
  installer " good-23ab "
  check "completed and linked" eval 'completed && said "Linked. Open the player from https://litgui.com/dashboard"'
  check "the service got the code, tagged for its server" test "$(head -n2 "$R/drops.log" | paste -sd,)" = "origin https://litgui.com,GOOD23AB"
  check "drop: root's file for the service's group, 0640" eval 'grep -q "^chown root:litgui-tunnel $R/var/lib/.litgui-install.*/code$" "$R/ops.log" && grep -q "^chmod 0640 $R/var/lib/.litgui-install.*/code$" "$R/ops.log"'
  check "nothing for volumio, nothing left behind" eval '! grep -q "chown volumio" "$R/ops.log" && nothing_left'
  check "the code is in no logged command and not in the output" eval '! grep -qi "good.\?23ab" "$R/ops.log" "$R/out.log"'
}

case_t59_link_asks_again_in_place() {
  make_stage
  installer "nope" "BADC2345" "GOOD2345"
  check "linked with the third answer" eval 'completed && said "Linked." && [ "$(grep -c "Pairing code:" "$R/out.log")" = 3 ]'
  check "a refusal lists the reasons" eval 'said "a typo, older than 15 minutes, already used" && said "confirmed yet, or your plan" '
  check "a mistyped code goes nowhere" eval '! grep -q NOPE "$R/drops.log"'
  rm -f "$R/var/lib/litgui-tunnel/claimed"
  installer "SLOW2345"
  check "no answer in time: still working, not refused, service left running" eval 'completed && said "Still working. LitGUI keeps trying" && ! said refused && started_last'
}

case_t59_update_never_touches_a_link() {
  make_stage
  installer; seed_link
  installer "GOOD2345"
  check "a linked player isn't asked" eval 'completed && ! said "Pairing code:" && said "Link kept" && old_link_intact'
  installer
  check "nor without a terminal" eval 'completed && old_link_intact'
  seed_link https://preview.litgui.com
  installer "GOOD2345"
  check "a link made at another server is none here: asked, linked" eval 'completed && said "Linked." && ! said "Replace the link"'
}

case_t59_link_command_keeps_unless_confirmed() {
  make_stage
  installer; seed_link
  link_command ""
  check "names the link as the dashboard does; Enter keeps it" eval 'said "linked: \"Den\" (ID $OLD_ID)" && said "Link kept." && old_link_intact && ! grep -q systemctl "$R/ops.log"'
  link_command
  check "no terminal keeps it" eval 'said "Link kept." && old_link_intact'
  link_command "GOOD2345" "y"
  check "anything but yes keeps it" eval 'said "Replace the link \"Den\" (ID $OLD_ID)?" && old_link_intact && [ ! -e "$R/drops.log" ]'
  link_command "GOOD2345" "yes"
  check "yes replaces it" eval 'said "Linked." && [ "$(cat "$R/var/lib/litgui-tunnel/claimed")" = new-id ] && [ ! -e "$R/var/lib/litgui-tunnel/store" ]'
  check "  the service saw only the new code, no old link" test "$(sed 1,2d "$R/drops.log" | paste -sd,)" = api-origin,device.key
  check "  names the old entry's slot; nothing left behind" eval 'said "The old entry \"Den\" (ID $OLD_ID) still takes a device slot" && nothing_left'
}

case_t59_link_comes_back_unless_the_new_one_holds() {
  local code
  for code in BADC2345 SLOW2345; do
    make_stage; installer
    seed_link
    link_command "$code" yes ""
    check "$code: the old link is back and running" eval 'old_link_intact && started_last && said "The old link is back." && nothing_left'
  done
  seed_link
  link_command HANG2345 yes
  check "terminal gone in the middle: the old link is back and running" eval 'old_link_intact && started_last && nothing_left'
}

case_t59_link_planted_entries() {
  make_stage
  installer
  mkdir -p "$R/var/lib/litgui-pair/code/x"; echo old > "$R/var/lib/litgui-pair/.code.1.ab"
  ln -s "$R/victims" "$R/var/lib/litgui-tunnel/claim"
  installer "GOOD2345"
  check "what others left in the drop directory is gone; linked" eval 'completed && nothing_left && said "Linked."'
  check "no symlink followed" victims_intact
  seed_link
  printf '{"state":"running","name":"D\033[2J\302\233n","x":""}\n' > "$R/run/litgui-tunnel/status.json"
  printf '\033[2Jx\n' > "$R/var/lib/litgui-tunnel/device-id"
  link_command ""
  check "no control byte from the service reaches root's terminal" eval '! LC_ALL=C grep -q "$(printf "[\001-\010\033\200-\377]")" "$R/out.log"'
}

# Uninstall ends remote access: run uninstall.sh's remove_all on what a
# real install (plus a pairing) left in the scratch root.
UNINSTALL="$(dirname "$INSTALL")/uninstall.sh"
run_uninstall() {  # run_uninstall <service still active: 0|1>
  (
    export LITGUI_INSTALL_LIB=1
    # shellcheck source=/dev/null
    . "$UNINSTALL"
    ROOT="$R"
    systemctl() { echo "systemctl $*" >> "$R/ops.log"; if [ "$1" = is-active ]; then [ "$ACTIVE" = 1 ]; fi; }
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
  mkdir -p "$R/run/litgui-tunnel"; echo '{"state":"running"}' > "$R/run/litgui-tunnel/status.json"
  cp "$R/var/lib/litgui-tunnel/device.key" "$R/victims/old.key"
  : > "$R/ops.log"
}
installed_left() { find "$R/usr" "$R/etc" "$R/var" "$R/run" -name '*litgui*'; }

case_t59_uninstall_ends_remote_access() {
  seed_paired_install
  ln -s "$R/victims" "$R/var/lib/litgui-pair/planted"
  run_uninstall 0
  check "exit 0" test $? = 0
  check "service stopped and disabled first" test "$(head -n1 "$R/ops.log")" = "systemctl disable --now litgui-tunnel.service"
  check "unit, wrapper, config, key, pairing and status gone" test -z "$(installed_left)"
  check "service user removed" grep -qxF "userdel litgui-tunnel" "$R/ops.log"
  check "a planted symlink is not followed" victims_intact
  run_main "$R/stage/install.sh" "$R/stage"
  check "installing again: completed, unpaired, new device key" eval 'completed && [ ! -e "$R/var/lib/litgui-tunnel/claimed" ] && ! cmp -s "$R/victims/old.key" "$R/var/lib/litgui-tunnel/device.key"'
}

case_t59_uninstall_fails_if_service_keeps_running() {
  seed_paired_install
  run_uninstall 1
  check "non-zero" test $? != 0
  check "says why, removes nothing" eval 'grep -q "ERROR: could not stop" "$R/out.log" && [ -e "$R/var/lib/litgui-tunnel/claimed" ]'
}

case_posix_sh_syntax() {
  local sh=sh f
  command -v dash >/dev/null 2>&1 && sh=dash
  for f in "$INSTALL" "$UNINSTALL"; do check "$sh -n $(basename "$f")" "$sh" -n "$f"; done
}

# ======================================================================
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
  t59_link_asked_only_with_a_terminal
  t59_link_with_a_code
  t59_link_asks_again_in_place
  t59_update_never_touches_a_link
  t59_link_command_keeps_unless_confirmed
  t59_link_comes_back_unless_the_new_one_holds
  t59_link_planted_entries
  t59_uninstall_ends_remote_access
  t59_uninstall_fails_if_service_keeps_running
  posix_sh_syntax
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
