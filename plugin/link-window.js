'use strict';

/**
 * When the player's page may take a pairing code. Volumio has no login, so a page that always took
 * one would let any guest link a player that nobody has linked yet. It is open
 *   - for an hour after the installer ran (install.sh, as root, writes the end into OPEN_FILE);
 *   - for an hour after the service dropped a link the server confirmed as removed;
 *   - for 10 minutes after the switch on LitGUI's settings page in Volumio.
 * All of it counts in uptime, and only within the boot it began in: a reboot closes, never extends.
 * A linked player closes it. Switched off by hand (offFile, kept with Volumio's settings), only the
 * switch opens it, also after a restart or an update, until the player has been linked.
 * Nothing here is secret; only root can write OPEN_FILE.
 */

var fs = require('fs');
var os = require('os');

var OPEN_FILE = '/etc/litgui-tunnel/link-open';
var BOOT_ID_FILE = '/proc/sys/kernel/random/boot_id';
var AFTER_UNLINK_S = 3600;
var SWITCH_S = 600;
// litgui-tunnel-wrapper.sh confirm_revoke: the detail of "idle" after a confirmed removal.
var UNLINKED = /^access revoked\b/;
var LINKED = { running: true, 'waiting-tunnel': true, lapsed: true };

/** Of a service status (index.js _readStatus; null: none): linked to an account, whatever the tunnel does. */
function isLinked(status) {
  return !!status && (status.claimed === true || LINKED[status.state] === true);
}

/** ... waiting for a pairing code. */
function waitsForCode(status) {
  return !!status && !isLinked(status) && (status.state === 'idle' || status.state === 'error');
}

function LinkWindow(opts) {
  opts = opts || {};
  this.openFile = opts.openFile || OPEN_FILE;
  this.bootIdFile = opts.bootIdFile || BOOT_ID_FILE;
  this.uptime = opts.uptime || os.uptime;
  this.now = opts.now || Date.now;
  this.offFile = opts.offFile;
  this.until = 0; // uptime; the switch, or an unlink seen
  this.off = fs.existsSync(this.offFile); // by hand: no hours, only the switch
}

LinkWindow.prototype.open = function () {
  this.until = this.uptime() + SWITCH_S;
};

LinkWindow.prototype.close = function () {
  this.until = 0;
  this.off = true;
  fs.writeFileSync(this.offFile, '');
};

/** Seconds the page still takes a code; `status` is the service's status (index.js _readStatus). */
LinkWindow.prototype.secondsLeft = function (status) {
  var up = this.uptime();
  if (isLinked(status)) {
    this.until = 0;
    if (this.off) {
      this.off = false;
      fs.unlink(this.offFile, function () {});
    }
    return 0;
  }
  if (this.off) return Math.max(0, this.until - up);
  if (status && status.state === 'idle' && UNLINKED.test(String(status.detail))) {
    var age = (this.now() - status.writtenAt) / 1000;
    if (age >= 0) this.until = Math.max(this.until, up + AFTER_UNLINK_S - age);
  }
  return Math.max(0, this.until - up, this._installerUntil() - up);
};

/** The end of the installer's hour, in this boot's uptime; 0 without one. */
LinkWindow.prototype._installerUntil = function () {
  try {
    var m = /^([0-9a-f-]{36}) ([0-9]{1,12})\n$/.exec(fs.readFileSync(this.openFile, 'utf8'));
    if (!m || m[1] !== fs.readFileSync(this.bootIdFile, 'utf8').trim()) return 0;
    return Number(m[2]);
  } catch (e) {
    return 0;
  }
};

module.exports = { LinkWindow: LinkWindow, isLinked: isLinked, waitsForCode: waitsForCode };
