#!/usr/bin/env node
'use strict';

/**
 * claude-hook-guard CLI
 *
 *   claude-hook-guard init [--user]      add the bundled hooks to settings.json
 *   claude-hook-guard kill-switch on|off|status
 *   claude-hook-guard bypass issue [sec] [reason] | revoke | status
 *   claude-hook-guard list               list bundled hooks
 *
 * init patches a Claude Code settings.json (project ./.claude/ by default, or
 * ~/.claude/ with --user) so the hooks run on PreToolUse. It's idempotent and
 * backs up any existing file first.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const paths = require('../src/paths.js');

const HOOKS_DIR = path.join(__dirname, '..', 'hooks');

// Each bundled hook and the PreToolUse matcher it should run on.
const BUNDLED = [
  { file: 'dangerous-command-guard.js', matcher: 'Bash|Edit|Write' },
  { file: 'cloud-sync-git-guard.js', matcher: 'Edit|Write' },
];

function log(s) { process.stdout.write(s + '\n'); }

// ---- init ---------------------------------------------------------------

function settingsPath(useUser) {
  const base = useUser ? paths.configDir() : path.join(process.cwd(), '.claude');
  return path.join(base, 'settings.json');
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; }
}

function cmdInit(args) {
  const useUser = args.includes('--user');
  const file = settingsPath(useUser);
  const existing = fs.existsSync(file) ? readJson(file) : null;
  if (fs.existsSync(file) && existing === null) {
    log('Refusing to touch ' + file + ' — it is not valid JSON. Fix it first.');
    process.exit(1);
  }
  const settings = existing || {};
  settings.hooks = settings.hooks || {};
  const pre = settings.hooks.PreToolUse = settings.hooks.PreToolUse || [];

  let added = 0;
  for (const { file: hookFile, matcher } of BUNDLED) {
    const abs = path.join(HOOKS_DIR, hookFile);
    const cmd = 'node ' + JSON.stringify(abs); // quoted to survive spaces in the path
    const already = JSON.stringify(pre).includes(hookFile);
    if (already) { log('  already present: ' + hookFile); continue; }
    pre.push({ matcher, hooks: [{ type: 'command', command: cmd }] });
    added++;
    log('  added: ' + hookFile + '  (matcher ' + matcher + ')');
  }

  if (added === 0) { log('Nothing to do — all bundled hooks already configured.'); return; }

  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) fs.copyFileSync(file, file + '.bak');
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n', 'utf8');
  log('');
  log('Wrote ' + file + (fs.existsSync(file + '.bak') ? '  (backup: ' + path.basename(file) + '.bak)' : ''));
  log('Restart Claude Code or start a new session for hooks to take effect.');
}

// ---- kill-switch --------------------------------------------------------

function cmdKillSwitch(args) {
  const sub = (args[0] || 'status').toLowerCase();
  const lock = paths.killSwitchFile();
  if (sub === 'on') {
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, JSON.stringify({
      enabledAt: new Date().toISOString(),
      reason: args[1] || 'manual',
      operator: os.userInfo().username,
    }) + '\n', 'utf8');
    log('kill-switch ON — every claude-hook-guard hook is bypassed (and logged).');
    log('  ' + lock);
    log('  turn off: claude-hook-guard kill-switch off');
  } else if (sub === 'off') {
    if (fs.existsSync(lock)) fs.unlinkSync(lock);
    log('kill-switch OFF — normal operation.');
  } else {
    if (fs.existsSync(lock)) {
      const m = readJson(lock) || {};
      log('kill-switch ON');
      log('  enabledAt: ' + m.enabledAt);
      log('  reason: ' + m.reason);
      log('  operator: ' + m.operator);
    } else {
      log('kill-switch OFF');
    }
  }
}

// ---- bypass token -------------------------------------------------------

function cmdBypass(args) {
  const sub = (args[0] || 'status').toLowerCase();
  const file = paths.bypassTokenFile();
  if (sub === 'issue') {
    const ttlSec = /^\d+$/.test(args[1] || '') ? Math.min(parseInt(args[1], 10), 600) : 60;
    const reason = (/^\d+$/.test(args[1] || '') ? args[2] : args[1]) || 'manual';
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      issuedAt: Date.now(),
      expiresAt: Date.now() + ttlSec * 1000,
      reason,
      operator: os.userInfo().username,
    }) + '\n', 'utf8');
    log('bypass token issued — expires in ' + ttlSec + 's.');
  } else if (sub === 'revoke') {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    log('bypass token revoked.');
  } else {
    if (!fs.existsSync(file)) { log('no bypass token.'); return; }
    const m = readJson(file) || {};
    const remain = (m.expiresAt || 0) - Date.now();
    if (remain <= 0) { fs.unlinkSync(file); log('bypass token expired (cleared).'); }
    else log('bypass token active, ' + Math.round(remain / 1000) + 's left.');
  }
}

// ---- list / help --------------------------------------------------------

function cmdList() {
  log('Bundled hooks (in ' + HOOKS_DIR + '):');
  for (const { file, matcher } of BUNDLED) log('  ' + file + '   PreToolUse matcher: ' + matcher);
}

function help() {
  log([
    'claude-hook-guard',
    '',
    'Usage:',
    '  claude-hook-guard init [--user]                 add bundled hooks to settings.json',
    '  claude-hook-guard list                          list bundled hooks',
    '  claude-hook-guard kill-switch on|off|status     emergency: bypass all hooks',
    '  claude-hook-guard bypass issue [sec] [reason]   time-boxed single bypass',
    '  claude-hook-guard bypass revoke|status',
    '',
    'init targets ./.claude/settings.json (project) or ~/.claude/settings.json (--user).',
  ].join('\n'));
}

const [cmd, ...rest] = process.argv.slice(2);
switch ((cmd || '').toLowerCase()) {
  case 'init': cmdInit(rest); break;
  case 'kill-switch': cmdKillSwitch(rest); break;
  case 'bypass': cmdBypass(rest); break;
  case 'list': cmdList(); break;
  case '': case '-h': case '--help': case 'help': help(); break;
  default: log('Unknown command: ' + cmd + '\n'); help(); process.exit(1);
}
