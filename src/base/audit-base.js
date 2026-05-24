'use strict';

/**
 * AuditBase — for hooks whose only job is to record an event reliably.
 *
 * Unlike LoggingBase (which fails open on domain errors to stay out of the
 * user's way), AuditBase treats a missing record as the failure: if the audit
 * can't be written, it fails closed. Use it for incident capture or any trail
 * that must not have gaps.
 *
 * No decision authority: emitDecision() throws. Call observe(event) from
 * execute() to record.
 */

const { HookBase } = require('./hook-base.js');

class AuditBase extends HookBase {
  /** A missing audit record is itself the incident → fail closed. */
  onError(err) {
    this.setAudit({
      errorClass: err.name || 'Error',
      recoveryPath: 'fail-closed-audit-failure',
    });

    if (!this._emitted) {
      try {
        process.stdout.write(JSON.stringify({
          decision: 'block',
          reason: 'AuditBase fail-closed (audit failure): ' + (err.message || String(err)),
        }) + '\n');
      } catch (_) {}
    }
    process.exit(1);
  }

  /** Record an event. Merges in any fields set via setAudit(). */
  observe(event) {
    if (!event || typeof event !== 'object') {
      throw new Error('AuditBase.observe: event object required');
    }
    this.auditLog(Object.assign({}, this._auditEvent, event));
  }

  emitDecision(payload) {
    throw new Error('AuditBase: emitDecision not allowed (audit hooks have no decision authority)');
  }
}

module.exports = { AuditBase };
