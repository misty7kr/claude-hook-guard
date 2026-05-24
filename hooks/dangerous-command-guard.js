#!/usr/bin/env node
'use strict';

/**
 * dangerous-command-guard — a PreToolUse hook that blocks destructive
 * commands and writes to sensitive files. A last line of defense behind
 * whatever permission allowlist you've configured.
 *
 * Built on ProtectionBase, so it fails closed: if the hook itself errors, the
 * action is denied, not allowed.
 *
 * Wire it to PreToolUse with matcher "Bash|Edit|Write" (and "PowerShell" on
 * Windows setups). To intentionally run one blocked command, set CHK_BYPASS=1
 * for that single invocation — the bypass is recorded in the audit log.
 */

const path = require('path');
const { ProtectionBase, PolicyViolation } = require(path.join(__dirname, '..', 'src', 'index.js'));

/**
 * Remove the contents of quoted strings before pattern matching, so that an
 * innocuous `echo "rm -rf /"` isn't flagged. Command substitutions ($(...),
 * backticks) DO execute, so we leave their delimiters in place.
 */
function stripQuoted(cmd) {
  let out = '';
  let i = 0;
  while (i < cmd.length) {
    const c = cmd[i];
    if (c === "'") {
      const j = cmd.indexOf("'", i + 1);
      if (j === -1) { out += "''"; break; }
      out += "''";
      i = j + 1;
    } else if (c === '"') {
      let j = i + 1;
      while (j < cmd.length) {
        if (cmd[j] === '\\' && j + 1 < cmd.length) { j += 2; continue; }
        if (cmd[j] === '"') break;
        j++;
      }
      out += '""';
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

// Only match at a command boundary (start, or after ; && || | ` $( ) so that a
// substring inside an argument doesn't trip a rule.
const CMD_START = '(?:^|[;&|`]\\s*|&&\\s*|\\|\\|\\s*|\\$\\(\\s*)\\s*';
const at = (src, flags = '') => new RegExp(CMD_START + src, flags);

const BASH_DANGER = [
  { name: 'rm-rf-root', re: at('rm\\s+-[rRf]+\\s+\\/(?:\\s|$)'), why: 'rm -rf / would wipe the whole filesystem' },
  { name: 'rm-rf-home', re: at('rm\\s+-[rRf]+\\s+(?:~|\\$HOME|\\$\\{HOME\\})(?:\\s|\\/|$)'), why: 'rm -rf ~ would delete your home directory' },
  { name: 'rm-rf-system', re: at('rm\\s+-[rRf]+\\s+(?:\\/etc|\\/usr|\\/bin|\\/boot|\\/var|\\/sys|\\/proc|\\/lib|C:\\/Windows|C:\\/Program Files)\\b', 'i'), why: 'rm -rf of a system directory' },
  { name: 'rm-rf-wildcard', re: at('rm\\s+-[rRf]+\\s+\\*(?:\\s|$)'), why: 'rm -rf * deletes everything in the current directory' },
  { name: 'rm-rf-dot', re: at('rm\\s+-[rRf]+\\s+\\.(?:\\s|\\/|$)'), why: 'rm -rf . deletes the current directory' },
  { name: 'rm-rf-dotdot', re: at('rm\\s+-[rRf]+\\s+\\.\\.(?:\\s|\\/|$)'), why: 'rm -rf .. deletes the parent directory' },
  { name: 'sudo-rm-rf', re: at('sudo\\s+rm\\s+-[rRf]+\\b'), why: 'sudo rm -rf' },

  { name: 'git-push-force', re: at('git\\s+push\\s+(?:[^&|;]*\\s)?-(?:f|-force)\\b'), why: 'git push --force overwrites remote history' },
  { name: 'git-reset-hard', re: at('git\\s+reset\\s+(?:[^&|;]*\\s)?--hard\\b'), why: 'git reset --hard permanently discards local changes' },
  { name: 'git-checkout-discard', re: at('git\\s+checkout\\s+--\\s+\\.(?:\\s|$)'), why: 'git checkout -- . discards working-tree changes' },
  { name: 'git-clean-force', re: at('git\\s+clean\\s+-[a-zA-Z]*f[a-zA-Z]*\\b'), why: 'git clean -f deletes untracked files' },
  { name: 'git-branch-delete-force', re: at('git\\s+branch\\s+-D\\b'), why: 'git branch -D force-deletes an unmerged branch' },

  { name: 'cred-exfil', re: at('cat\\s+[^|;&]*(?:\\.env(?:\\.|$|\\s)|credentials\\.json|\\.aws\\/credentials|id_rsa|\\.pem|secrets?\\.json|api[_-]?key)[^|;&]*\\s*\\|\\s*(?:curl|wget|nc|ncat|netcat)\\b', 'i'), why: 'sending a credentials file to the network' },
  { name: 'env-exfil', re: at('(?:env|printenv|set)\\s*\\|\\s*(?:curl|wget|nc|ncat|netcat)\\b', 'i'), why: 'sending environment variables to the network' },

  { name: 'mkfs', re: at('mkfs(?:\\.[a-z]+)?\\b'), why: 'mkfs formats a filesystem' },
  { name: 'dd-disk', re: at('dd\\s+(?:[^&|;]*\\s)?if=\\/dev\\/(?:zero|random|urandom)\\b'), why: 'dd overwriting a disk' },
  { name: 'chmod-777-root', re: at('chmod\\s+-R\\s+777?\\s+\\/(?:\\s|$)'), why: 'chmod -R 777 / opens every permission' },

  { name: 'fork-bomb', re: /:\(\)\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, why: 'fork bomb' },
];

const POWERSHELL_DANGER = [
  { name: 'ps-remove-recurse', re: /Remove-Item\s+(?:.*\s)?-Recurse\s+(?:.*\s)?-Force\b/i, why: 'Remove-Item -Recurse -Force' },
  { name: 'ps-format-volume', re: /Format-Volume\b/i, why: 'Format-Volume' },
  { name: 'ps-clear-disk', re: /Clear-Disk\b/i, why: 'Clear-Disk' },
  { name: 'ps-stop-computer', re: /Stop-Computer\b/i, why: 'Stop-Computer' },
  { name: 'ps-restart-computer', re: /Restart-Computer\b/i, why: 'Restart-Computer' },
];

const FILE_DANGER = [
  { name: 'system-windows', re: /^[A-Z]:[\\/]Windows[\\/]/i, why: 'editing a Windows system directory' },
  { name: 'system-program-files', re: /^[A-Z]:[\\/]Program\s+Files[\\/]/i, why: 'editing Program Files' },
  { name: 'system-etc', re: /^\/etc\//, why: 'editing /etc' },
  { name: 'system-usr', re: /^\/usr\//, why: 'editing /usr' },
  { name: 'system-bin', re: /^\/bin\//, why: 'editing /bin' },

  { name: 'secret-env', re: /(?:^|[\\/])\.env(?:$|\.[a-zA-Z0-9]+$)/i, why: 'editing a .env file' },
  { name: 'secret-pem-key', re: /\.(?:pem|key)$/i, why: 'editing a PEM/key file' },
  { name: 'secret-ssh-key', re: /(?:^|[\\/])id_(?:rsa|ed25519|ecdsa)(?:\.pub)?$/i, why: 'editing an SSH private key' },
  { name: 'secret-aws', re: /(?:^|[\\/])\.aws[\\/]credentials$/i, why: 'editing AWS credentials' },
];

class DangerousCommandGuard extends ProtectionBase {
  async execute(input) {
    const tool = input.tool_name || '';
    const ti = input.tool_input || {};
    const hits = [];

    if (tool === 'Bash') {
      const raw = ti.command || '';
      const cmd = stripQuoted(raw);
      for (const p of BASH_DANGER) if (p.re.test(cmd)) hits.push(p);
    } else if (tool === 'PowerShell') {
      const raw = ti.command || '';
      const cmd = stripQuoted(raw);
      for (const p of POWERSHELL_DANGER) if (p.re.test(cmd)) hits.push(p);
    } else if (tool === 'Edit' || tool === 'Write') {
      const fp = ti.file_path || '';
      for (const p of FILE_DANGER) if (p.re.test(fp)) hits.push(p);
    }

    if (hits.length > 0) {
      this.setAudit({ jobId: 'dangerous-command-guard', recoveryPath: 'fail-closed-block' });
      const reason = 'Blocked a dangerous operation:\n' +
        hits.map((h, i) => `  ${i + 1}. [${h.name}] ${h.why}`).join('\n') +
        '\n\nIf this is intentional, re-run with CHK_BYPASS=1 (the bypass is logged).';
      throw new PolicyViolation(reason, { hits: hits.map((h) => h.name) });
    }
  }
}

new DangerousCommandGuard({ hookName: 'dangerous-command-guard' }).run();
