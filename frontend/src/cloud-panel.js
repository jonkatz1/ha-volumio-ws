/**
 * Cloud panel entry — T57, T70.
 *
 * Boot module for the player shell the tunnel-auth Worker serves on the
 * device host (T70: {uuid}.litgui.app / {uuid}.litgui.dev). The shell
 * places <volumio-panel cloud-host="{location.host}"> in the DOM; the panel
 * itself validates the attribute (UUIDv4 device host AND its own host) and
 * boots the CloudAdapter (mode precedence: cloud-host > standalone > ha).
 * This entry only needs to register the element — importing
 * volumio-panel.js does that.
 *
 * Build: npm run build:cloud   (rollup.cloud.js — output goes to the
 * sibling litgui-site checkout's tunnel-auth-worker/shell-src/, which
 * commits the bundle; the Worker deploy ships it).
 */

import "./volumio-panel.js";
