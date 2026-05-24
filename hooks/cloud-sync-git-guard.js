#!/usr/bin/env node
'use strict';

/**
 * cloud-sync-git-guard — a PreToolUse hook that refuses to let you keep working
 * in a git repo that a file-sync service has corrupted.
 *
 * The problem: Dropbox, iCloud Drive, OneDrive, Google Drive and Synology Drive
 * sync your *working tree* but treat the `.git` directory as just more files.
 * When two machines touch the same repo, you get conflicted-copy files, a
 * working tree out of step with `.git`, and HEAD pointing at a commit the other
 * machine never saw. Commit or push from that state and you can delete a pile
 * of files on the remote without meaning to.
 *
 * This hook checks, before an Edit/Write inside a sync-folder git repo, for:
 *   - conflicted-copy files left by the sync service
 *   - a HEAD that's many commits behind the remote default branch
 *   - a working tree missing a lot of files relative to the remote
 * and blocks with recovery steps if it looks corrupted.
 *
 * Built on ProtectionBase (fails closed). Results are cached per-repo for 30
 * minutes so it doesn't fetch on every edit.
 *
 * Config (env):
 *   CHK_SYNC_PATTERNS          extra path substrings (comma-separated) that
 *                              mark a sync folder, added to the built-ins
 *   CHK_GIT_DELETION_THRESHOLD deletions-vs-remote that trigger a block (100)
 *   CHK_GIT_BEHIND_THRESHOLD   commits-behind-remote that trigger a block (5)
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');
const { ProtectionBase, PolicyViolation, paths } = require(path.join(__dirname, '..', 'src', 'index.js'));

const LOCK_TTL_MS = 30 * 60 * 1000;
const DELETION_THRESHOLD = parseInt(process.env.CHK_GIT_DELETION_THRESHOLD, 10) || 100;
const BEHIND_THRESHOLD = parseInt(process.env.CHK_GIT_BEHIND_THRESHOLD, 10) || 5;

const SYNC_PATTERNS = [
  'Dropbox',
  'OneDrive',
  'SynologyDrive',
  'Synology',
  'Google Drive',
  'GoogleDrive',
  'My Drive',
  'CloudStorage',           // macOS: ~/Library/CloudStorage/GoogleDrive-...
  'Mobile Documents',       // macOS iCloud
  'com~apple~CloudDocs',    // macOS iCloud Drive
  ...(process.env.CHK_SYNC_PATTERNS || '').split(',').map((s) => s.trim()).filter(Boolean),
];
const SYNC_RE = new RegExp(SYNC_PATTERNS.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'i');

function sh(cmd, cwd, timeoutMs = 8000) {
  try {
    return execSync(cmd, { cwd, encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (_) {
    return null;
  }
}

// The remote's default branch (e.g. origin/main or origin/master).
function remoteDefaultRef(cwd) {
  const head = sh('git symbolic-ref --quiet refs/remotes/origin/HEAD', cwd);
  if (head) return head.replace(/^refs\//, '');
  for (const b of ['origin/main', 'origin/master']) {
    if (sh(`git rev-parse --verify --quiet ${b}`, cwd)) return b;
  }
  return null;
}

class CloudSyncGitGuard extends ProtectionBase {
  async execute(input) {
    const fp = ((input.tool_input && input.tool_input.file_path) || '').split('\\').join('/');
    if (!fp) return;

    // Walk up to the git root containing this file.
    let dir = path.dirname(fp);
    let gitRoot = null;
    for (let i = 0; i < 20 && dir && dir !== path.dirname(dir); i++) {
      if (fs.existsSync(path.join(dir, '.git'))) { gitRoot = dir; break; }
      dir = path.dirname(dir);
    }
    if (!gitRoot) return;            // not a git repo
    if (!SYNC_RE.test(gitRoot)) return; // not inside a known sync folder

    this.setAudit({
      runId: 'csg-' + Date.now() + '-' + Math.floor(Math.random() * 1000),
      jobId: 'cloud-sync-git-guard',
      recoveryPath: gitRoot,
    });

    // 30-minute per-repo cache so we don't fetch on every edit.
    const cacheDir = paths.cacheDir();
    try { fs.mkdirSync(cacheDir, { recursive: true }); } catch (_) {}
    const hash = crypto.createHash('md5').update(gitRoot).digest('hex').slice(0, 12);
    const lockFile = path.join(cacheDir, `git-sync-${hash}.lock`);
    try {
      const stat = fs.statSync(lockFile);
      if (Date.now() - stat.mtimeMs < LOCK_TTL_MS && fs.readFileSync(lockFile, 'utf8') === 'PASS') {
        return; // verified clean recently
      }
    } catch (_) {}

    // 1. Conflicted-copy files left by the sync service.
    const conflicts = sh('git ls-files --others --exclude-standard', gitRoot);
    const conflictHits = (conflicts || '')
      .split('\n')
      .filter((f) => /conflicted copy|_Conflict|\(\d+\)\.|\.sync-conflict/i.test(f))
      .slice(0, 5);
    if (conflictHits.length) {
      throw new PolicyViolation(
        [
          'Cloud-sync conflict files detected in this git repo — blocking.',
          '',
          'git root: ' + gitRoot,
          'files:',
          ...conflictHits.map((f) => '  ' + f),
          '',
          'Recovery:',
          '  1. cd ' + gitRoot,
          '  2. git fetch && git diff <remote-default-branch> --stat   # see the damage',
          '  3. back up real changes, then resolve or remove the conflict files',
          '',
          'Best fix: move this repo out of the sync folder and sync via git push/pull instead.',
        ].join('\n'),
        { gitRoot, conflicts: conflictHits }
      );
    }

    // 2/3. Compare against the remote default branch.
    sh('git fetch --quiet origin', gitRoot, 10000);
    const ref = remoteDefaultRef(gitRoot);
    if (!ref) { try { fs.writeFileSync(lockFile, 'PASS'); } catch (_) {} return; }

    const behind = parseInt(sh(`git rev-list --count HEAD..${ref}`, gitRoot) || '0', 10);
    let deletions = 0;
    const stat = sh(`git diff ${ref} --shortstat`, gitRoot);
    if (stat) {
      const m = stat.match(/(\d+)\s+deletion/);
      if (m) deletions = parseInt(m[1], 10);
    }

    if (behind >= BEHIND_THRESHOLD || deletions >= DELETION_THRESHOLD) {
      try { fs.writeFileSync(lockFile, 'FAIL'); } catch (_) {}
      throw new PolicyViolation(
        [
          'Possible cloud-sync corruption of this git repo — blocking.',
          '',
          'git root: ' + gitRoot,
          `HEAD is ${behind} commits behind ${ref} (limit ${BEHIND_THRESHOLD})`,
          `working tree has ${deletions} deletions vs ${ref} (limit ${DELETION_THRESHOLD})`,
          '',
          'Why this is dangerous: the sync service syncs the working tree but not',
          '.git, so this state can be a partial copy. Committing/pushing it could',
          'delete many files on the remote.',
          '',
          'Recovery:',
          '  1. cd ' + gitRoot,
          '  2. git diff ' + ref + ' > /tmp/wip.patch   # back up any real changes',
          '  3. git reset --hard ' + ref + '            # restore a clean tree',
          '  4. re-apply only the changes you meant to make',
          '',
          'Best fix: move this repo out of the sync folder and sync via git push/pull instead.',
        ].join('\n'),
        { gitRoot, behind, deletions, ref }
      );
    }

    try { fs.writeFileSync(lockFile, 'PASS'); } catch (_) {}
  }
}

new CloudSyncGitGuard({ hookName: 'cloud-sync-git-guard' }).run();
