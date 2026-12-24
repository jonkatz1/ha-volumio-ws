#!/bin/bash
# The one-liner installer (litgui-site install.sh) with this plugin: fresh,
# over 0.1.1, and with npm failing. The plugin that is installed afterwards is
# started on the same Node. Real npm (needs the npm registry); curl,
# miniunzip and sudo are stand-ins, the root step is only recorded.
#
#   ONE_LINER=<litgui-site>/install.sh [NODE=<node>] [NPM_CLI=<npm-cli.js>] bash tests/plugin/one-liner.test.sh
# Volumio 3: Node 14.15.4 with npm 6.14.10; Volumio 4: Node 20.5.1 with npm 9.8.0.
# Needs: git with the tag plugin-v0.1.1, unzip, flock (or perl).
set -u
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
: "${ONE_LINER:?set ONE_LINER to install.sh of litgui-site}"
export NODE="${NODE:-$(command -v node)}"
export NPM_CLI="${NPM_CLI:-$(npm root -g)/npm/bin/npm-cli.js}"
PASS=0; FAIL=0
check() { local d="$1"; shift; if "$@"; then PASS=$((PASS + 1)); echo "  ok   - $d"; else FAIL=$((FAIL + 1)); echo "  FAIL - $d"; fi; }

T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/data"
export T
# The plugin as it is on disk, without what isn't in git.
mkdir "$T/src"
(cd "$REPO" && git ls-files -z plugin | xargs -0 cp --parents -t "$T/src")
(cd "$T/src/plugin" && "$NODE" -e '
  // a stored (uncompressed) zip: no zip program needed
  const fs=require("fs"),path=require("path"),crc=b=>{let c=~0;for(const x of b){c^=x;for(let k=0;k<8;k++)c=c&1?(c>>>1)^0xEDB88320:c>>>1;}return ~c>>>0;};
  const files=[];(function walk(d){for(const e of fs.readdirSync(d,{withFileTypes:true})){const p=path.posix.join(d,e.name);e.isDirectory()?walk(p):files.push(p);}})(".");
  const out=[],dir=[];let at=0;
  for(const f of files){const n=Buffer.from(f),b=fs.readFileSync(f),h=Buffer.alloc(26);h.writeUInt16LE(10,0);h.writeUInt16LE(0x5000,8);h.writeUInt32LE(crc(b),10);h.writeUInt32LE(b.length,14);h.writeUInt32LE(b.length,18);h.writeUInt16LE(n.length,22);
    const o=Buffer.alloc(14);o.writeUInt32LE(at,10);out.push(Buffer.from("PK\x03\x04"),h,n,b);dir.push(Buffer.from("PK\x01\x02\x0a\0"),h,o,n);at+=30+n.length+b.length;}
  const d=Buffer.concat(dir),e=Buffer.alloc(22);e.write("PK\x05\x06");e.writeUInt16LE(files.length,8);e.writeUInt16LE(files.length,10);e.writeUInt32LE(d.length,12);e.writeUInt32LE(at,16);
  fs.writeFileSync(process.argv[1],Buffer.concat([...out,d,e]));' "$T/plugin.zip")
printf '#!/bin/bash\nwhile [ "$1" != -o ]; do shift; done; cp "$T/plugin.zip" "$2"\n' > "$T/bin/curl"
printf '#!/bin/bash\nexec unzip -q -o "$3" -d "$5"\n' > "$T/bin/miniunzip"
printf '#!/bin/bash\necho "$1" >> "$T/sudo.log"; cat > /dev/null\n' > "$T/bin/sudo"
# (Windows refuses a rename while a virus scanner still reads the new files: try again)
cat > "$T/bin/node" << 'NODE'
#!/bin/bash
if [ "$(uname -o)" = Msys ]; then
  for _ in {1..20}; do "$NODE" "$@" 2> /dev/null && exit; sleep 0.5; done
fi
exec "$NODE" "$@"
NODE
printf '#!/bin/bash\necho "${FAKE_UID:-1000}"\n' > "$T/bin/id"
# A player set to German: stat names the file types in German unless asked for C.
cat > "$T/bin/stat" << STAT
#!/bin/bash
out="\$("$(command -v stat)" "\$@")" || exit
if [ "\${LC_ALL:-}" != C ]; then out="\${out/regular file/reguläre Datei}"; fi
printf '%s\n' "\$out"
STAT
# Git Bash has no flock; perl's is the same call on the same open file.
command -v flock > /dev/null ||
  printf '#!/bin/bash\nexec perl -e '"'"'open(my $f, ">&=", $ARGV[1]) or exit 2; exit(flock($f, 6) ? 0 : 1)'"'"' -- "$@"\n' > "$T/bin/flock"
cat > "$T/bin/npm" << 'NPM'
#!/bin/bash
case "${NPM_BREAKS:-}" in
  waits) (cd / && touch "$T/npm-runs" && until [ -e "$T/go" ]; do sleep 0.1; done); exec "$NODE" "$NPM_CLI" "$@" ;;
  outlives) cd /; touch "$T/npm-runs"; until [ -e "$T/go" ]; do sleep 0.1; done ;;
  offline) exec "$NODE" "$NPM_CLI" "$@" --registry=http://127.0.0.1:1 --cache="$T/empty-cache" --fetch-retries=0 ;;
  halfway) "$NODE" "$NPM_CLI" "$@" > /dev/null 2>&1; rm -rf node_modules/express; echo "npm ERR! broke off" >&2; exit 1 ;;
  killed) "$NODE" "$NPM_CLI" "$@" > /dev/null 2>&1; rm -rf node_modules/express; kill -TERM "$ONE_LINER_PID"; exit 1 ;;
  *) exec "$NODE" "$NPM_CLI" "$@" ;;
esac
NPM
chmod +x "$T/bin/"*
sed -e "s|^PLUGIN_DIR=.*|PLUGIN_DIR=\"$T/data/plugins/user_interface/litgui\"|" -e "s|^WORK_PARENT=\"/data\"|WORK_PARENT=\"$T/data\"|" \
  -e "s|^PLUGIN_SHA256=.*|PLUGIN_SHA256=\"$(sha256sum "$T/plugin.zip" | cut -d' ' -f1)\"|" \
  -e 's|^set -e$|set -e; export ONE_LINER_PID=$$|' "$ONE_LINER" > "$T/install.sh"
P="$T/data/plugins/user_interface/litgui"
run() { : > "$T/sudo.log"; LC_ALL= LANG=de_DE.UTF-8 PATH="$T/bin:$PATH" NPM_BREAKS="${1:-}" bash "$T/install.sh" > "$T/out.log" 2>&1; RC=$?; }
version() { sed -n 's/^  "version": "\(.*\)",/\1/p' "$P/package.json"; }
# Starts the installed plugin and asks it for its page.
serves() {
  (cd "$P" && "$NODE" -e '
    const fs=require("fs"),http=require("http"),no=()=>{};
    const cfg=fs.readFileSync("config.json");
    fs.writeFileSync("config.json",JSON.stringify({port:{type:"number",value:17777}}));
    const C=require("./index.js"),cc={logger:{info:no,warn:no,error:no},pluginManager:{getPlugin:no}};
    const c=new C({coreCommand:cc,logger:cc.logger,configManager:{}});
    const end=n=>{fs.writeFileSync("config.json",cfg);process.exit(n);};
    process.on("uncaughtException",()=>end(1));
    Promise.resolve(c.onVolumioStart()).then(()=>c.onStart()).then(()=>{
      let left=40; // 10 s
      (function ask(){http.get("http://127.0.0.1:17777/",r=>end(r.statusCode===200?0:1)).on("error",()=>--left?setTimeout(ask,250):end(1));})();
    });' > /dev/null 2>&1)
}
no_leftovers() { [ "$(ls -A "$T/data" | grep -vxF .litgui-installer.lock)" = plugins ] && [ "$(ls -A "${P%/*}")" = litgui ]; }
fingerprint() { (cd "$P" && find . -type f | sort | xargs sha256sum | sha256sum); }

echo "# $("$NODE" -v), npm $("$NODE" "$NPM_CLI" -v)"
echo "# as root"
FAKE_UID=0 run
check "refused with a plain message, nothing done" eval '[ "$RC" != 0 ] && grep -q "ERROR: please run this as the volumio user" "$T/out.log" && [ -z "$(ls -A "$T/data")" ] && [ ! -s "$T/sudo.log" ]'
echo "# fresh install"
run
check "exit 0" test "$RC" = 0
[ "$RC" = 0 ] || tail -15 "$T/out.log"
check "0.2.0 with its modules, and it runs" eval '[ "$(version)" = 0.2.0 ] && serves'
check "next step: switch it on" eval 'grep -A1 "^Next steps:" "$T/out.log" | grep -q "1\. .*Enable the LitGUI toggle" && ! grep -q vrestart "$T/out.log"'
check "then the root step, once" test "$(grep -c . "$T/sudo.log")" = 1
check "nothing left over" no_leftovers

echo "# fresh install, npm fails"
rm -rf "$T/data/plugins"
run offline
check "non-zero, says so, no root step" eval '[ "$RC" != 0 ] && grep -q "ERROR: LitGUI.s modules could not be installed" "$T/out.log" && [ ! -s "$T/sudo.log" ]'
check "no half plugin" test ! -e "$P"

echo "# over 0.1.1"
mkdir -p "${P%/*}"
git -C "$REPO" archive plugin-v0.1.1 plugin | tar -x -C "$T"; mv "$T/plugin" "$P"
(cd "$P" && "$NODE" "$NPM_CLI" install --production --no-audit --no-fund > /dev/null 2>&1)
check "0.1.1 runs" eval '[ "$(version)" = 0.1.1 ] && serves'
before="$(fingerprint)"
for how in offline halfway killed; do
  run "$how"
  check "npm $how: non-zero, no root step" eval '[ "$RC" != 0 ] && [ ! -s "$T/sudo.log" ]'
  check "npm $how: 0.1.1 is as it was, and runs" eval '[ "$(fingerprint)" = "$before" ] && serves'
  check "npm $how: nothing left over" no_leftovers
done
# cut off between the two renames, and earlier: the next run, even one that fails, repairs it
mkdir "$T/data/.litgui-install.cutoff01" "$T/data/.litgui-install.cutoff02"
mv "$P" "$T/data/.litgui-install.cutoff01/old"; mkdir "$T/data/.litgui-install.cutoff01/new" "$T/data/.litgui-install.cutoff02/new"
run offline
check "after a cut-off swap: 0.1.1 is back as it was, and runs" eval '[ "$(fingerprint)" = "$before" ] && serves'
check "after a cut-off swap: nothing left over" no_leftovers
echo "# two at once"
rm -f "$T/npm-runs" "$T/go"
PATH="$T/bin:$PATH" NPM_BREAKS=waits bash "$T/install.sh" > "$T/first.log" 2>&1 &
first=$!
until [ -e "$T/npm-runs" ]; do sleep 0.1; done
staged="$(cd "$T/data" && find .litgui-install.* | sort)"
run
check "the second stops and says why" eval '[ "$RC" != 0 ] && grep -qxF "The LitGUI installer is already running on this player." "$T/out.log" && [ ! -s "$T/sudo.log" ]'
check "the first one's files are untouched" eval '[ -n "$staged" ] && [ "$(cd "$T/data" && find .litgui-install.* | sort)" = "$staged" ] && [ "$(fingerprint)" = "$before" ]'
touch "$T/go"; wait "$first"; FIRST_RC=$?
check "the first finishes: 0.2.0 runs, nothing left over" eval '[ "$FIRST_RC" = 0 ] && [ "$(version)" = 0.2.0 ] && serves && no_leftovers'

echo "# kill -9, with npm still running"
rm -f "$T/npm-runs" "$T/go"
PATH="$T/bin:$PATH" NPM_BREAKS=outlives bash "$T/install.sh" > "$T/first.log" 2>&1 &
first=$!
until [ -e "$T/npm-runs" ]; do sleep 0.1; done
kill -KILL "$first"; wait "$first" 2> /dev/null
check "its folder is left" test -n "$(ls -d "$T/data/.litgui-install."* 2> /dev/null)"
run
check "the next run isn't held up: 0.2.0 runs" eval '[ "$RC" = 0 ] && serves'
touch "$T/go"
check "and has cleared it" no_leftovers

run
check "update: exit 0, 0.2.0 runs" eval '[ "$RC" = 0 ] && [ "$(version)" = 0.2.0 ] && serves'
check "update: next step: restart Volumio" eval 'grep -A1 "^Next steps:" "$T/out.log" | grep -qxF "  1. Restart Volumio: volumio vrestart"'
check "update: nothing left over" no_leftovers
run
check "again: exit 0, 0.2.0 runs" eval '[ "$RC" = 0 ] && serves && no_leftovers'

echo "pass=$PASS fail=$FAIL"
[ "$FAIL" = 0 ] || { tail -20 "$T/out.log"; exit 1; }
