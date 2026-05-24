'use strict';

/**
 * Unit tests for the base classes, including fault injection:
 *   - malformed audit event (missing keys)
 *   - double emitDecision
 *   - timeout enforcement
 *   - emitDecision blocked on logging/audit bases
 *
 * Run: node test/base.test.js   (exit 0 = all pass)
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');

const {
  HookBase, REQUIRED_AUDIT_KEYS, AUDIT_LOG_DIR,
  ProtectionBase, PolicyViolation,
  LoggingBase, AuditBase,
} = require(path.join(__dirname, '..', 'src', 'index.js'));

let pass = 0, fail = 0;
function t(name, fn) {
  try {
    fn();
    pass++;
    console.log('  PASS ' + name);
  } catch (e) {
    fail++;
    console.log('  FAIL ' + name + ' — ' + e.message);
  }
}

console.log('[HookBase]');

t('constructor: throws when hookName missing', () => {
  assert.throws(() => new HookBase({}), /hookName is required/);
});

t('constructor: caps timeoutMs above 5000 to 5000', () => {
  const h = new HookBase({ hookName: 'test', timeoutMs: 99999 });
  assert.strictEqual(h.timeoutMs, 5000);
});

t('constructor: negative/NaN timeoutMs falls back to 5000', () => {
  assert.strictEqual(new HookBase({ hookName: 'test', timeoutMs: -1 }).timeoutMs, 5000);
  assert.strictEqual(new HookBase({ hookName: 'test', timeoutMs: NaN }).timeoutMs, 5000);
});

t('REQUIRED_AUDIT_KEYS has exactly 6 keys', () => {
  assert.deepStrictEqual(REQUIRED_AUDIT_KEYS, [
    'runId', 'step', 'jobId', 'workerTokenHash', 'recoveryPath', 'errorClass',
  ]);
});

t('auditLog: throws when a required key is missing', () => {
  const h = new HookBase({ hookName: '__test_audit_missing__' });
  assert.throws(() => h.auditLog({ runId: 'x' }), /missing required key/);
});

t('auditLog: appends NDJSON when all keys present', () => {
  const h = new HookBase({ hookName: '__test_audit_ok__' });
  h.auditLog({ runId: 'r1', step: 1, jobId: 'j1', workerTokenHash: 'h1', recoveryPath: 'p1', errorClass: '' });
  const logFile = path.join(AUDIT_LOG_DIR, '__test_audit_ok__.ndjson');
  assert(fs.existsSync(logFile));
  assert(fs.readFileSync(logFile, 'utf8').includes('"runId":"r1"'));
  fs.unlinkSync(logFile);
});

t('setAudit: sets partial keys, leaves others at default', () => {
  const h = new HookBase({ hookName: 'test' });
  h.setAudit({ runId: 'abc', step: 5 });
  assert.strictEqual(h._auditEvent.runId, 'abc');
  assert.strictEqual(h._auditEvent.step, 5);
  assert.strictEqual(h._auditEvent.jobId, '');
});

t('emitDecision: throws on double emit', () => {
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = () => true;
  try {
    const h = new HookBase({ hookName: 'test' });
    h.emitDecision({ decision: 'allow' });
    assert.throws(() => h.emitDecision({ decision: 'allow' }), /already emitted/);
  } finally {
    process.stdout.write = origWrite;
  }
});

t('execute: throws when subclass does not override', async () => {
  const h = new HookBase({ hookName: 'test' });
  let caught = null;
  try { await h.execute({}); } catch (e) { caught = e; }
  assert(caught && /subclass override required/.test(caught.message));
});

t('withTimeout: rejects a promise that never settles', async () => {
  const h = new HookBase({ hookName: 'test', timeoutMs: 50 });
  let caught = null;
  try { await h.withTimeout(new Promise(() => {})); } catch (e) { caught = e; }
  assert(caught && /exceeded 50ms/.test(caught.message));
});

console.log('[ProtectionBase]');

t('PolicyViolation carries name, message, meta', () => {
  const e = new PolicyViolation('nope', { foo: 1 });
  assert.strictEqual(e.name, 'PolicyViolation');
  assert.strictEqual(e.message, 'nope');
  assert.deepStrictEqual(e.meta, { foo: 1 });
});

t('ProtectionBase extends HookBase', () => {
  class P extends ProtectionBase {}
  const p = new P({ hookName: 'test' });
  assert(p instanceof HookBase && p instanceof ProtectionBase);
});

console.log('[LoggingBase]');

t('LoggingBase: emitDecision throws', () => {
  class L extends LoggingBase {}
  assert.throws(() => new L({ hookName: 'test' }).emitDecision({}), /not allowed/);
});

console.log('[AuditBase]');

t('AuditBase: emitDecision throws', () => {
  class A extends AuditBase {}
  assert.throws(() => new A({ hookName: 'test' }).emitDecision({}), /not allowed/);
});

t('AuditBase.observe: throws on non-object', () => {
  class A extends AuditBase {}
  assert.throws(() => new A({ hookName: 'test' }).observe('x'), /event object required/);
});

t('AuditBase.observe: partial keys merge to full record', () => {
  class A extends AuditBase {}
  new A({ hookName: '__test_observe_partial__' }).observe({ runId: 'x' });
  const logFile = path.join(AUDIT_LOG_DIR, '__test_observe_partial__.ndjson');
  assert(fs.existsSync(logFile));
  fs.unlinkSync(logFile);
});

console.log('');
console.log('=== result ===');
console.log('PASS: ' + pass);
console.log('FAIL: ' + fail);
process.exit(fail > 0 ? 1 : 0);
