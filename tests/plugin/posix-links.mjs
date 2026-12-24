// Linux symlink behaviour for the plugin tests on Windows, where creating a symlink needs a privilege
// and Node does not know Git Bash's own link format (MSYS=winsymlinks:sys: a file with the System
// attribute holding "!<symlink>", a UTF-16LE mark, the target text and a NUL). Importing this patches
// the shared `fs` module so that such a file acts as the link it is on the device: stat / open / read
// follow it (ENOENT when the target is missing), lstat and readlink see the link. The tests can then
// pass real links between the wrapper (bash) and the plugin (Node) in both directions.
// On Linux nothing is patched.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const MAGIC = Buffer.concat([Buffer.from("!<symlink>"), Buffer.from([0xff, 0xfe])]);

if (process.platform === "win32") {
  const real = { ...fs };
  const err = (code, p) => Object.assign(new Error(`${code}: '${p}'`), { code, path: String(p) });
  // (not real.readFileSync: Node implements it with the patched fs.openSync)
  const head = Buffer.alloc(16384);
  const target = (p) => {
    let fd;
    try { fd = real.openSync(p, "r"); } catch { return null; }
    let n = 0;
    try { n = real.readSync(fd, head, 0, head.length, 0); } catch {} finally { real.closeSync(fd); }
    return head.subarray(0, Math.min(n, MAGIC.length)).equals(MAGIC) ? head.toString("utf16le", MAGIC.length, n).replace(/\0$/, "") : null;
  };
  // the path a link leads to ("" = an absolute POSIX target, which never exists here)
  const follow = (p) => {
    for (let t, i = 0; (t = target(p)) !== null; i++) {
      if (i > 40) throw err("ELOOP", p);
      const next = /^[a-z]:\//i.test(t) ? t : path.resolve(path.dirname(String(p)), t);
      if (!real.existsSync(next)) throw err("ENOENT", p);
      p = next;
    }
    return p;
  };
  const sync = (name) => { fs[name] = (p, ...a) => real[name](typeof p === "number" ? p : follow(p), ...a); };
  const callback = (name) => {
    fs[name] = (p, ...a) => {
      try { p = follow(p); } catch (e) { return void process.nextTick(a.at(-1), e); }
      real[name](p, ...a);
    };
  };
  sync("statSync");
  sync("readFileSync");
  sync("createReadStream");
  callback("stat");
  callback("readFile");
  fs.existsSync = (p) => { try { return real.existsSync(follow(p)); } catch { return false; } };
  fs.openSync = (p, flags, ...a) => {
    if (target(p) === null) return real.openSync(p, flags, ...a);
    throw err("ELOOP", p); // every open in the plugin is O_NOFOLLOW or O_EXCL
  };
  fs.lstatSync = (p, ...a) => {
    const st = real.lstatSync(p, ...a);
    if (target(p) !== null) st.isSymbolicLink = () => true;
    return st;
  };
  fs.readlinkSync = (p) => {
    const t = target(p);
    if (t === null) { real.lstatSync(p); throw err("EINVAL", p); }
    return t;
  };
  fs.symlinkSync = (text, p) => {
    if (target(p) !== null) throw err("EEXIST", p);
    real.writeFileSync(p, Buffer.concat([MAGIC, Buffer.from(`${text}\0`, "utf16le")]), { flag: "wx" });
    execFileSync("attrib", ["+s", path.resolve(p)]);
  };
}

/** Git Bash on Windows (a plain "bash" may be WSL's), bash elsewhere. */
export const BASH = process.platform === "win32"
  ? path.resolve(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "../../../bin/bash.exe")
  : "bash";

/** Run a bash script that can create and read symlinks; returns stdout. */
export function bash(script, env) {
  return execFileSync(BASH, ["-c", script], { encoding: "utf8", env: { ...process.env, MSYS: "winsymlinks:sys", ...env } });
}
