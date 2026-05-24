'use strict';

/**
 * ValidationBase — for hooks that run a set of checks and report all failures
 * at once. Extends ProtectionBase, so it fails closed.
 *
 * Use it when you want to validate output or state against several rules and
 * surface every failure in a single message (rather than one-at-a-time). A
 * common case is a Stop hook that verifies the agent actually finished the job.
 *
 * Subclass contract:
 *   - In execute(input): register checks with addCheck(name, fn), then call
 *     await runChecks(ctx). Any check returning a non-empty string is a
 *     failure; returning null/''/false passes.
 *   - Do NOT override onError(): a failed check throws PolicyViolation and the
 *     base blocks with the accumulated details.
 */

const { ProtectionBase, PolicyViolation } = require('./protection-base.js');

class ValidationBase extends ProtectionBase {
  constructor(opts) {
    super(opts);
    this.checks = [];
    this.errors = [];
  }

  /**
   * Register a validation rule.
   * @param {string} name  Identifier shown in failure output.
   * @param {(ctx) => (string|null|Promise<string|null>)} fn
   *   Returns a failure reason string, or a falsy value to pass.
   */
  addCheck(name, fn) {
    if (!name || typeof name !== 'string') {
      throw new Error('ValidationBase.addCheck: name (string) required');
    }
    if (typeof fn !== 'function') {
      throw new Error('ValidationBase.addCheck: fn(ctx) function required');
    }
    this.checks.push({ name, fn });
  }

  /**
   * Run every registered check. Failures accumulate in this.errors; if any
   * failed, throw a single PolicyViolation carrying all of them.
   */
  async runChecks(ctx) {
    this.errors = [];
    for (const { name, fn } of this.checks) {
      let msg;
      try {
        msg = await fn(ctx);
      } catch (err) {
        // A check that throws is treated as a failure — never as "passed".
        msg = 'check threw: ' + (err.message || String(err));
      }
      if (msg) this.errors.push('[' + name + '] ' + msg);
    }

    if (this.errors.length > 0) {
      throw new PolicyViolation(
        'validation failed (' + this.errors.length + ' errors)',
        {
          details: this.errors,
          errorClass: 'ValidationFailed',
          checkCount: this.checks.length,
          failCount: this.errors.length,
        }
      );
    }
  }

  /** Format accumulated failures for a Stop hook additionalContext string. */
  formatErrors() {
    if (this.errors.length === 0) return '';
    return [
      '[VALIDATION] failed — fix the items below and produce the output again:',
      ...this.errors.map((e) => '  x ' + e),
      '',
      'Do not proceed until every item is resolved.',
    ].join('\n');
  }
}

module.exports = { ValidationBase };
