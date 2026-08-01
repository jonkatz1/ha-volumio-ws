/**
 * Cloud panel entry — T57.
 *
 * Boot module for the cloud-served player page. The host page places
 * <volumio-panel cloud-host="{uuid}.litgui.com"> in the DOM; the panel
 * itself validates the attribute and boots the CloudAdapter (mode
 * precedence: cloud-host > standalone > ha). This entry only needs to
 * register the element — importing volumio-panel.js does that.
 *
 * Build: npm run build:cloud   (rollup.cloud.js — output goes to the
 * litgui-site repo, which serves and commits the bundle).
 */

import "./volumio-panel.js";
