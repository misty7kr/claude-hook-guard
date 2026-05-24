'use strict';

/**
 * claude-hook-guard — production-grade base classes for Claude Code hooks.
 *
 * Pick the base that matches what your hook does:
 *   ProtectionBase  block a disallowed action (fail closed)
 *   ValidationBase  run many checks, report all failures at once (fail closed)
 *   LoggingBase     observe/record without blocking (fail open on domain errors)
 *   AuditBase       record an event that must not be missed (fail closed)
 *   HookBase        the root, if you need full control
 */

const { HookBase, REQUIRED_AUDIT_KEYS, AUDIT_LOG_DIR } = require('./base/hook-base.js');
const { ProtectionBase, PolicyViolation } = require('./base/protection-base.js');
const { ValidationBase } = require('./base/validation-base.js');
const { LoggingBase, InfraError, isInfraError } = require('./base/logging-base.js');
const { AuditBase } = require('./base/audit-base.js');
const paths = require('./paths.js');

module.exports = {
  HookBase,
  ProtectionBase,
  ValidationBase,
  LoggingBase,
  AuditBase,
  PolicyViolation,
  InfraError,
  isInfraError,
  REQUIRED_AUDIT_KEYS,
  AUDIT_LOG_DIR,
  paths,
};
