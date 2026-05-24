'use strict';

/**
 * Resolves the directories the kit writes to.
 *
 * Honors CLAUDE_CONFIG_DIR (the same env var Claude Code uses) and falls back
 * to ~/.claude. Audit logs and control files live under <configDir>/hooks/.
 */

const path = require('path');
const os = require('os');

function configDir() {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

function hooksDir() {
  return path.join(configDir(), 'hooks');
}

// Append-only NDJSON audit logs, one file per hook.
function auditDir() {
  return path.join(hooksDir(), '.audit');
}

// Short-lived caches (e.g. per-repo verification locks).
function cacheDir() {
  return path.join(hooksDir(), '.cache');
}

// Operator kill-switch lock file (see bin/cli.js `kill-switch`).
function killSwitchFile() {
  return path.join(auditDir(), 'KILL_SWITCH');
}

// Time-boxed bypass token (see bin/cli.js `bypass`).
function bypassTokenFile() {
  return path.join(auditDir(), 'BYPASS_TOKEN');
}

module.exports = {
  configDir,
  hooksDir,
  auditDir,
  cacheDir,
  killSwitchFile,
  bypassTokenFile,
};
