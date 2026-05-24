'use strict';

/**
 * ProtectionBase — for hooks that block disallowed actions.
 *
 * Use it when a policy violation must stop the action: guarding system files,
 * blocking destructive commands, refusing edits to protected paths. The whole
 * point is that it fails closed — if the policy check throws, OR the hook
 * itself errors, the action is blocked, never silently allowed.
 *
 * Subclass contract:
 *   - execute(input): run the policy check; throw new PolicyViolation(reason)
 *     to block. Returning normally allows the action.
 *   - Do NOT override onError() — fail-closed is the guarantee this class makes.
 */

const { HookBase } = require('./hook-base.js');

/** Throw this from execute() to block the action with an explanation. */
class PolicyViolation extends Error {
  constructor(reason, meta) {
    super(reason);
    this.name = 'PolicyViolation';
    this.meta = meta || {};
  }
}

class ProtectionBase extends HookBase {
  /** Always blocks: a policy violation or any internal error denies the action. */
  onError(err) {
    const isPolicy = err && err.name === 'PolicyViolation';
    const reason = isPolicy
      ? err.message
      : 'ProtectionBase fail-closed (internal hook error): ' + (err.message || String(err));

    this.setAudit({
      errorClass: isPolicy ? 'PolicyViolation' : (err.name || 'Error'),
      recoveryPath: 'fail-closed-block',
    });

    if (!this._emitted) {
      this.emitDecision({
        decision: 'block',
        reason,
        meta: isPolicy ? (err.meta || {}) : undefined,
      });
    }
    // Persist the audit record before exiting.
    this._safeAuditLog('error', err);
    process.exit(1);
  }

  /**
   * Stop hooks block differently from PreToolUse hooks: they use
   * hookSpecificOutput.blockStop instead of decision:'block'. Use this helper
   * inside a Stop hook to report why the agent must keep working.
   */
  emitStopBlock(hookEventName, additionalContext) {
    if (this._emitted) {
      throw new Error('ProtectionBase.emitStopBlock: decision already emitted');
    }
    this.emitDecision({
      hookSpecificOutput: { hookEventName, blockStop: true, additionalContext },
    });
  }
}

module.exports = { ProtectionBase, PolicyViolation };
