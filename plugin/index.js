'use strict';

/**
 * LitGUI plugin controller.
 *
 * Volumio's plugin runtime instantiates this controller, calls
 * onVolumioStart() during boot, then onStart() once the user enables
 * the plugin. On start the plugin does TWO independent things, each
 * isolated so one failing never prevents the other or stops the plugin:
 *
 *   1. Express server (port from config.json, default 7777) — the
 *      PRIMARY access path. Serves ./ui/ statically and is always
 *      reachable at http://<volumio>:<port> regardless of which UI is
 *      selected in Volumio's settings. A catch-all route returns
 *      index.html so the client-side-routed SPA works on deep links
 *      (e.g. /playback) just as it does under Volumio's own server.
 *
 *   2. registerThirdPartyUI — the DISCOVERY/kiosk path. Lists LitGUI in
 *      Settings → System → User Interface Style so users with an
 *      attached display can set it as the default UI at the root URL.
 *
 * Node convention: Volumio 3's plugin runtime is Node 14 here (>=8
 * required), so this file uses ES5 prototype style (var, function
 * constructor). The bundled UI is ES module syntax — that's served to
 * the browser, not run in Node.
 */

var libQ = require('kew');
var express = require('express');
var path = require('path');
var fs = require('fs');

var DEFAULT_PORT = 7777;

module.exports = ControllerLitGUI;

function ControllerLitGUI(context) {
  this.context = context;
  this.commandRouter = this.context.coreCommand;
  this.logger = this.context.logger;
  this.configManager = this.context.configManager;

  this.port = DEFAULT_PORT;
  this.expressApp = null;
  this.expressServer = null;
}

ControllerLitGUI.prototype.onVolumioStart = function () {
  // Read the Express port from config.json using plain fs — no external
  // config library needed for a single read-only value. config.json sits
  // next to this file. Any read/parse failure falls back to DEFAULT_PORT
  // so a missing or malformed config never stops the plugin from starting.
  this.port = DEFAULT_PORT;
  try {
    var raw = fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8');
    var cfg = JSON.parse(raw);
    var configured = cfg && cfg.port && cfg.port.value;
    if (typeof configured === 'number' && configured > 0) {
      this.port = configured;
    }
  } catch (e) {
    this.logger.warn(
      '[LitGUI] Could not read port from config.json, using default ' +
      DEFAULT_PORT + ': ' + (e && e.message ? e.message : e)
    );
  }
  return libQ.resolve();
};

ControllerLitGUI.prototype.onStart = function () {
  var self = this;

  // ── Path 1: Express server (primary access) ───────────────
  // Wrapped so a failure here (e.g. port in use) logs a warning but
  // does NOT prevent registerThirdPartyUI or stop the plugin.
  try {
    self._startExpress();
  } catch (e) {
    self.logger.warn(
      '[LitGUI] Express server failed to start: ' + (e && e.message ? e.message : e)
    );
  }

  // ── Path 2: registerThirdPartyUI (discovery / kiosk) ──────
  // Independent of Express; isolated for the same reason.
  try {
    var uiData = {
      uiPrettyName: 'LitGUI',
      uiName: 'litgui',
      uiPath: __dirname + '/ui'
    };
    self.commandRouter.registerThirdPartyUI(uiData);
    self.logger.info('[LitGUI] Third Party UI registered at /litgui/');
  } catch (e) {
    self.logger.warn(
      '[LitGUI] registerThirdPartyUI failed: ' + (e && e.message ? e.message : e)
    );
  }

  return libQ.resolve();
};

ControllerLitGUI.prototype._startExpress = function () {
  var self = this;

  var port = self.port || DEFAULT_PORT;

  var uiDir = path.join(__dirname, 'ui');
  var app = express();

  // Serve static assets (index.html, litgui-panel.js, favicon.svg).
  app.use(express.static(uiDir));

  // Parse JSON request bodies for the cloud API routes below. Mounted
  // before the routes (which read req.body) and before the SPA fallback.
  app.use(express.json());

  // Cloud routes (T55). Registered ahead of the SPA fallback so GET
  // routes return JSON instead of index.html. Bodies are deferred to
  // the pinned Model-B contract; these 501 stubs lock the mount order
  // and are testable now.
  app.post('/api/pair', function (req, res) {
    res.status(501).json({ error: 'Not implemented (pending contract)' });
  });
  app.get('/api/cloud', function (req, res) {
    res.status(501).json({ error: 'Not implemented (pending contract)' });
  });
  app.post('/api/unpair', function (req, res) {
    res.status(501).json({ error: 'Not implemented (pending contract)' });
  });

  // SPA fallback: any GET that didn't match a static file returns
  // index.html so client-side routes (e.g. /playback) resolve. Using a
  // middleware (not app.get('*')) avoids path-pattern parsing quirks.
  app.use(function (req, res, next) {
    if (req.method !== 'GET') return next();
    res.sendFile(path.join(uiDir, 'index.html'));
  });

  self.expressApp = app;
  self.expressServer = app.listen(port, function () {
    self.logger.info('[LitGUI] Express serving UI on port ' + port);
  });

  self.expressServer.on('error', function (err) {
    self.logger.warn(
      '[LitGUI] Express server error: ' + (err && err.message ? err.message : err)
    );
  });
};

ControllerLitGUI.prototype.onStop = function () {
  var self = this;

  // Close the Express server so the port is freed and the plugin can be
  // cleanly restarted. Guarded — onStop must resolve even if Express
  // never started.
  try {
    if (self.expressServer) {
      self.expressServer.close();
      self.expressServer = null;
      self.expressApp = null;
      self.logger.info('[LitGUI] Express server stopped');
    }
  } catch (e) {
    self.logger.warn(
      '[LitGUI] Error stopping Express server: ' + (e && e.message ? e.message : e)
    );
  }

  // Volumio exposes no deregister API for Third Party UIs in the public
  // commandRouter surface. The user's UI selection persists; disabling
  // or uninstalling the plugin makes the UI files unavailable but the
  // setting stays pointed at LitGUI until they switch back.
  this.logger.info('[LitGUI] Plugin stopped');
  return libQ.resolve();
};

ControllerLitGUI.prototype.getConfigurationFiles = function () {
  return ['config.json'];
};

// -------------------------------------------------------------
// Cloud-state persistence (opaque). Read/write/delete a JSON blob with
// no field assumptions -- the Model-B pairing reshape changes the stored
// shape, not these helpers. CLOUD_STATE_PATH is a constant: plugin-dir
// means state resets on plugin reinstall; moving it outside /data would
// persist it across reinstall -- a one-line change, deferred to when the
// route bodies land. Defined ahead of use (routes are stubs for now).
var CLOUD_STATE_PATH = path.join(__dirname, 'cloud-state.json');

function readCloudState() {
  try {
    return JSON.parse(fs.readFileSync(CLOUD_STATE_PATH, 'utf8'));
  } catch (e) {
    return null;
  }
}

function writeCloudState(state) {
  fs.writeFileSync(CLOUD_STATE_PATH, JSON.stringify(state, null, 2));
}

function deleteCloudState() {
  try {
    fs.unlinkSync(CLOUD_STATE_PATH);
  } catch (e) {}
}
