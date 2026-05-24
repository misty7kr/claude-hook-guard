'use strict';

/**
 * HookBase — the root base class every hook extends.
 *
 * A Claude Code hook is a short-lived process: it reads a JSON event on stdin,
 * decides what to do, and writes a JSON decision on stdout. Most hooks people
 * publish are a bare stdin reader wrapped in a try/catch that swallows errors —
 * which means a buggy hook silently *fails open* and stops protecting you.
 *
 * HookBase fixes that by owning the lifecycle:
 *   1. Parse stdin JSON (throws on malformed input).
 *   2. Enforce a timeout (default 5s, hard cap 5s) so a hung hook can't wedge
 *      the session.
 *   3. Emit at most one decision on stdout.
 *   4. Write a structured audit record on every run (success, error, bypass).
 *   5. Default error policy is explicit fail-closed; subclasses override
 *      onError() to choose their own policy.
 *
 * Subclasses MUST override execute(input). They should NOT write their own
 * try/catch, call process.exit() directly, or write to stdout directly — the
 * base owns those so the guarantees above always hold.
 */

const fs = require('fs');
const path = require('path');
const { auditDir, killSwitchFile, bypassTokenFile } = require('../paths.js');

// The audit record schema. Every field is always present so downstream log
// processors can rely on a stable shape.
const REQUIRED_AUDIT_KEYS = [
  'runId',          // unique id for this hook invocation
  'step',           // optional ordinal within a larger workflow
  'jobId',          // logical job/operation name
  'workerTokenHash',// hashed worker identity (never log raw secrets)
  'recoveryPath',   // what recovery action was taken, if any
  'errorClass',     // error category when outcome === 'error'
];

const AUDIT_LOG_DIR = auditDir();

class HookBase {
  /**
   * @param {object} opts
   * @param {string} opts.hookName  Required. Used as the audit log filename.
   * @param {number} [opts.timeoutMs=5000]  Positive, capped at 5000.
   */
  constructor(opts) {
    if (!opts || typeof opts.hookName !== 'string' || !opts.hookName.trim()) {
      throw new Error('HookBase: hookName is required (string)');
    }
    this.hookName = opts.hookName;

    const t = Number(opts.timeoutMs);
    this.timeoutMs = (!Number.isFinite(t) || t <= 0 || t > 5000) ? 5000 : t;

    this._emitted = false;
    this._eventName = ''; // set from stdin (hook_event_name) so error policies can format per event
    this._auditEvent = {
      runId: '',
      step: 0,
      jobId: '',
      workerTokenHash: '',
      recoveryPath: '',
      errorClass: '',
    };

    try {
      if (!fs.existsSync(AUDIT_LOG_DIR)) {
        fs.mkdirSync(AUDIT_LOG_DIR, { recursive: true });
      }
    } catch (_) { /* retried at append time */ }
  }

  /** Read all of stdin and JSON.parse it. Empty input resolves to {}. */
  async readStdin() {
    return new Promise((resolve, reject) => {
      let buf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => { buf += chunk; });
      process.stdin.on('end', () => {
        try {
          if (!buf.trim()) return resolve({});
          resolve(JSON.parse(buf));
        } catch (err) {
          reject(new Error('HookBase.readStdin: invalid JSON — ' + err.message));
        }
      });
      process.stdin.on('error', reject);
    });
  }

  /** Low-level single stdout write. Throws if called twice. */
  _rawEmit(payload) {
    if (this._emitted) {
      throw new Error('HookBase: decision already emitted');
    }
    process.stdout.write(JSON.stringify(payload) + '\n');
    this._emitted = true;
  }

  /** Write the single stdout decision. Throws if called twice. */
  emitDecision(payload) {
    if (!payload || typeof payload !== 'object') {
      throw new Error('HookBase.emitDecision: payload object required');
    }
    this._rawEmit(payload);
  }

  /**
   * Block the action reliably, formatted for the current hook event, then exit.
   *
   * Exit codes matter here: with valid JSON the correct code is 0 (the decision
   * is carried in the JSON, not the exit status). For events where there is no
   * JSON way to block — or when we never learned the event because stdin failed
   * to parse — we fall back to exit 2 with the reason on stderr, which Claude
   * Code treats as a blocking error. Exit 1 would be a *non-blocking* error and
   * the action would proceed (fail open), so we never use it to block.
   */
  _blockAndExit(reason, err) {
    this._safeAuditLog('error', err);
    this._emitBlock(reason);
  }

  /** Emit a block for the current event and exit. Does NOT write an audit
   *  record — callers that have already audited (e.g. LoggingBase) use this. */
  _emitBlock(reason) {
    if (!this._emitted) {
      const ev = this._eventName;
      try {
        if (ev === 'PreToolUse') {
          this._rawEmit({
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: reason,
            },
          });
          process.exit(0);
        }
        if (ev === 'Stop' || ev === 'SubagentStop') {
          this._rawEmit({
            decision: 'block',
            reason,
            hookSpecificOutput: { hookEventName: ev },
          });
          process.exit(0);
        }
      } catch (_) { /* fall through to stderr block */ }
      try { process.stderr.write(reason + '\n'); } catch (_) {}
      process.exit(2);
    }
    process.exit(0);
  }

  /**
   * Set audit fields. run() flushes them automatically when the hook ends.
   * Call from execute()/onError().
   */
  setAudit(partial) {
    if (!partial || typeof partial !== 'object') return;
    for (const key of REQUIRED_AUDIT_KEYS) {
      if (key in partial) this._auditEvent[key] = partial[key];
    }
  }

  /**
   * Append one audit line. Throws if any required key is missing — prefer
   * setAudit() + the automatic flush in run() over calling this directly.
   */
  auditLog(event) {
    if (!event || typeof event !== 'object') {
      throw new Error('HookBase.auditLog: event object required');
    }
    for (const key of REQUIRED_AUDIT_KEYS) {
      if (!(key in event)) {
        throw new Error('HookBase.auditLog: missing required key — ' + key);
      }
    }
    const line = JSON.stringify(Object.assign(
      { ts: new Date().toISOString(), hook: this.hookName },
      event
    )) + '\n';
    fs.appendFileSync(path.join(AUDIT_LOG_DIR, this.hookName + '.ndjson'), line, 'utf8');
  }

  /**
   * Operator escape hatches, checked before any hook logic runs.
   *   - KILL_SWITCH lock  → bypass every hook (emergency operator override)
   *   - BYPASS_TOKEN file → time-boxed bypass that auto-expires
   *   - CHK_BYPASS=1 env  → single-command bypass
   * Returns the bypass kind (string) or null.
   */
  _isBypassed() {
    if (fs.existsSync(killSwitchFile())) return 'kill-switch';

    const tokenFile = bypassTokenFile();
    if (fs.existsSync(tokenFile)) {
      try {
        const meta = JSON.parse(fs.readFileSync(tokenFile, 'utf8'));
        if (meta.expiresAt && meta.expiresAt > Date.now()) return 'bypass-token';
        try { fs.unlinkSync(tokenFile); } catch (_) {}
      } catch (_) { /* ignore corrupt token */ }
    }

    if (process.env.CHK_BYPASS === '1') return 'env-var';
    return null;
  }

  /** Reject `promise` if it doesn't settle within this.timeoutMs. */
  withTimeout(promise) {
    const ms = this.timeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('HookBase.withTimeout: exceeded ' + ms + 'ms'));
      }, ms);
      Promise.resolve(promise).then(
        (val) => { clearTimeout(timer); resolve(val); },
        (err) => { clearTimeout(timer); reject(err); }
      );
    });
  }

  /**
   * Template method:
   *   1. bypass check → exit early if any escape hatch is active
   *   2. readStdin → execute → audit success
   *   3. on failure → onError (subclass policy) → audit error
   *   4. if onError itself throws → last-resort fail-closed
   */
  async run() {
    const bypass = this._isBypassed();
    if (bypass) {
      this.setAudit({ errorClass: 'Bypassed', recoveryPath: 'bypass-' + bypass });
      this._safeAuditLog('bypassed');
      process.exit(0);
      return;
    }

    try {
      const input = await this.withTimeout(this.readStdin());
      this._eventName = (input && input.hook_event_name) || '';
      await this.withTimeout(this.execute(input));
      this._safeAuditLog('success');
    } catch (err) {
      try {
        this.onError(err);
      } catch (innerErr) {
        this._fallbackFailClosed(innerErr);
      }
      this._safeAuditLog('error', err);
    }
  }

  /** Flush audit fields, filling blanks so the schema always validates. */
  _safeAuditLog(outcome, err) {
    try {
      const event = Object.assign({}, this._auditEvent);
      if (outcome === 'error' && err) {
        event.errorClass = event.errorClass || (err.name || 'Error');
      }
      for (const k of REQUIRED_AUDIT_KEYS) {
        if (event[k] === undefined || event[k] === null) event[k] = '';
      }
      event.outcome = outcome;
      this.auditLog(event);
    } catch (_) { /* never let audit failure crash the hook flow */ }
  }

  /** Last resort when onError() itself throws: reliable block via exit 2. */
  _fallbackFailClosed(err) {
    try {
      if (!this._emitted) {
        process.stderr.write('claude-hook-guard fallback fail-closed: ' + (err.message || String(err)) + '\n');
      }
    } catch (_) {}
    process.exit(2);
  }

  /** Subclasses MUST override with their domain logic. */
  async execute(input) {
    throw new Error('HookBase.execute: subclass override required');
  }

  /** Default error policy: explicit fail-closed. Subclasses may override. */
  onError(err) {
    this._blockAndExit('HookBase.onError default fail-closed: ' + (err.message || String(err)), err);
  }
}

module.exports = { HookBase, REQUIRED_AUDIT_KEYS, AUDIT_LOG_DIR };
