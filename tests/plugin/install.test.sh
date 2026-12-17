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

case_posix_sh_syntax() {
  if command -v dash >/dev/null 2>&1; then
    check "dash -n install.sh" dash -n "$INSTALL"
  else
    check "sh -n install.sh" sh -n "$INSTALL"
  fi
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
