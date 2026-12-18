/**
 * Rollup config for the cloud panel bundle (T57, T70).
 *
 * Same plugin pipeline as rollup.standalone.js — different entry and
 * output. T70: the bundle is part of the device-host shell that the
 * litgui-site tunnel-auth Worker serves (Workers Static Assets), so it
 * lands in litgui-site's tunnel-auth-worker/shell-src/: the CROSS-REPO
 * output path is deliberate, litgui-site commits the bundle and the Worker
 * deploy ships it.
 *
 * Output directory: the litgui-site checkout PAIRED with the checkout this
 * runs in — the sibling directory whose name is this one's with
 * "ha-volumio-ws" replaced by "litgui-site" (C:\dev\ha-volumio-ws ->
 * C:\dev\litgui-site, C:\dev\ha-volumio-ws-t70 -> C:\dev\litgui-site-t70),
 * so a worktree build never writes into the main checkout. LITGUI_SITE_DIR
 * overrides it. The build fails if the target is not a litgui-site checkout.
 *
 * Build:
 *   npm run build:cloud          // this bundle only (not in build:all)
 */

import path from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import resolve from "@rollup/plugin-node-resolve";
import terser from "@rollup/plugin-terser";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pairedSite = path.join(
  path.dirname(repoRoot),
  path.basename(repoRoot).replace(/^ha-volumio-ws/, "litgui-site")
);
const siteDir = process.env.LITGUI_SITE_DIR || pairedSite;
const shellSrc = path.join(siteDir, "tunnel-auth-worker", "shell-src");
if (!existsSync(shellSrc)) {
  throw new Error(`rollup.cloud.js: ${shellSrc} not found (set LITGUI_SITE_DIR to a litgui-site checkout)`);
}

export default {
  input: "src/cloud-panel.js",
  output: {
    file: path.join(shellSrc, "litgui-cloud-panel.js"),
    format: "es",
    sourcemap: false,
  },
  plugins: [
    resolve(),
    terser({
      output: {
        comments: false,
      },
    }),
  ],
};
