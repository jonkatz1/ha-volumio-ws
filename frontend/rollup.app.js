/**
 * Rollup config for the phone app bundle (P9-A).
 *
 * Same plugin pipeline as rollup.standalone.js — different entry and output. The CROSS-REPO output
 * path is deliberate, as in rollup.cloud.js: the litgui-app checkout next to this one commits the
 * bundle in its www/ and ships it in the app. LITGUI_APP_DIR overrides the checkout. The build
 * fails if the target is not a litgui-app checkout.
 *
 * Build:
 *   npm run build:app            // this bundle only (litgui-app's `npm run sync-panel` calls it)
 */

import path from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import resolve from "@rollup/plugin-node-resolve";
import terser from "@rollup/plugin-terser";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const appDir = process.env.LITGUI_APP_DIR || path.join(path.dirname(repoRoot), "litgui-app");
if (!existsSync(path.join(appDir, "capacitor.config.json"))) {
  throw new Error(`rollup.app.js: ${appDir} is not a litgui-app checkout (set LITGUI_APP_DIR)`);
}

export default {
  input: "src/app-panel.js",
  output: {
    file: path.join(appDir, "www", "litgui-app-panel.js"),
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
