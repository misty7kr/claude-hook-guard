'use strict';

/**
 * LoggingBase — for hooks that observe and record without blocking the user.
 *
 * Logging hooks track tool usage or progress; they shouldn't break the user's
 * work just because, say, a log directory wasn't writable. But "fail open on
 * any error" is too blunt: if stdin was malformed or the audit write failed,
 * that's an infrastructure problem and silently passing would hide it.
 *
 * So LoggingBase splits the difference:
 *   - Domain error (your execute() logic failed)        → fail OPEN  (exit 0)
 *   - Infra error (bad stdin / audit write / timeout)   → fail CLOSED (block)
 *   - Audit write itself fails                           → fail CLOSED (block)
 *
 * Mark infra-level failures by throwing InfraError (or a message prefixed
 * 'infra:'); HookBase's own stdin/audit/timeout errors are detected
 * automatically.
 *
 * Logging hooks have no decision authority: emitDecision() throws. Use
 * emitInfo() to inject additionalContext on prompt-stage events.
 */

const { HookBase } = require('./hook-base.js');

/** Throw this (or a message starting with 'infra:') to force fail-closed. */
class InfraError extends Error {
  constructor(reason, meta) {
    super(reason);
    this.name = 'InfraError';
    this.meta = meta || {};
  }
}

function isInfraError(err) {
  if (!err) return false;
  if (err instanceof InfraError) return true;
  const msg = String(err.message || '');
  if (/^infra:/i.test(msg)) return true;
  if (/HookBase\.readStdin|HookBase\.auditLog|HookBase\.withTimeout/.test(msg)) return true;
  return false;
}

class LoggingBase extends HookBase {
  onError(err) {
    const infra = isInfraError(err);

    this.setAudit({
      errorClass: infra ? 'InfraError' : (err.name || 'DomainError'),
      recoveryPath: infra ? 'fail-closed-infra' : 'fail-open-domain',
    });

    // Try to record the error. If even that fails, escalate to fail-closed.
    try {
      const event = Object.assign({}, this._auditEvent);
      for (const k of ['runId', 'step', 'jobId', 'workerTokenHash', 'recoveryPath', 'errorClass']) {
        if (event[k] === undefined || event[k] === null) event[k] = '';
      }
      event.outcome = 'error';
      event.errorMsg = err.message || String(err);
      event.infra = infra;
      this.auditLog(event);
    } catch (auditErr) {
      if (!this._emitted) {
        try {
          process.stdout.write(JSON.stringify({
            decision: 'block',
            reason: 'LoggingBase: audit write failed, escalating to fail-closed — ' + auditErr.message,
          }) + '\n');
        } catch (_) {}
      }
      process.exit(1);
    }

    if (infra) {
      if (!this._emitted) {
        try {
          process.stdout.write(JSON.stringify({
            decision: 'block',
            reason: 'LoggingBase fail-closed (infra error): ' + (err.message || String(err)),
          }) + '\n');
        } catch (_) {}
      }
      process.exit(1);
    }

    // Domain error → don't get in the user's way.
    process.exit(0);
  }

  emitDecision(payload) {
    throw new Error('LoggingBase: emitDecision not allowed (logging hooks have no decision authority)');
  }

  /** Inject additionalContext (no decision power) on prompt-stage events. */
  emitInfo({ hookEventName, additionalContext }) {
    if (!hookEventName || typeof hookEventName !== 'string') {
      throw new Error('LoggingBase.emitInfo: hookEventName (string) required');
    }
    if (typeof additionalContext !== 'string') {
      throw new Error('LoggingBase.emitInfo: additionalContext (string) required');
    }
    if (this._emitted) {
      throw new Error('LoggingBase.emitInfo: decision already emitted');
    }
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName, additionalContext },
    }) + '\n');
    this._emitted = true;
  }
}

module.exports = { LoggingBase, InfraError, isInfraError };
