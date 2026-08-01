/**
 * Rollup config for the cloud panel bundle (T57).
 *
 * Same plugin pipeline as rollup.standalone.js — different entry and
 * output. The bundle lands in the litgui-site repo's player/ directory,
 * next to the cloud host page: the CROSS-REPO output path is deliberate,
 * litgui-site commits and serves the bundle (same ship-pre-built model
 * as plugin/ui/litgui-panel.js).
 *
 * The relative path assumes the sibling checkout layout
 * C:\dev\ha-volumio-ws + C:\dev\litgui-site.
 *
 * Build:
 *   npm run build:cloud          // this bundle only (not in build:all)
 */

import resolve from "@rollup/plugin-node-resolve";
import terser from "@rollup/plugin-terser";

export default {
  input: "src/cloud-panel.js",
  output: {
    file: "../../litgui-site/player/litgui-cloud-panel.js",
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
