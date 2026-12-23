/** Pure policy invariants for the DSH-side UM retry defaults. */
import assert from 'node:assert/strict'

import {
  UM_PROVIDER_TIMEOUT_MS,
  UM_RETRYABLE_CODES,
  UM_RETRY_INTERVAL_MS,
  UM_RETRY_MAX_RETRIES,
  UM_RETRY_POLICY,
  UM_RETRY_WINDOW_MS,
  UM_STREAM_IDLE_TIMEOUT_MS,
  defaultRetryPolicy,
  effectiveRetryInterval,
  isLegacyRetryPolicy,
  isRetryableCode,
  retryPolicyUpgrade,
} from '../lib/retry-policy.js'

assert.equal(UM_RETRY_INTERVAL_MS, 3000)
assert.equal(UM_RETRY_MAX_RETRIES, 60)
assert.equal(UM_RETRY_WINDOW_MS, 180000)
assert.equal(UM_STREAM_IDLE_TIMEOUT_MS, 30 * 60 * 1000)
assert.ok(UM_PROVIDER_TIMEOUT_MS >= UM_STREAM_IDLE_TIMEOUT_MS)
assert.deepEqual([...UM_RETRYABLE_CODES], [
  'UM_SESSION_RENEWING', 'UM_BACKEND_UNAVAILABLE', 'UM_UPSTREAM_UNREACHABLE',
])
for (const forbidden of [
  'SERVER', 'TRANSPORT', 'TIMEOUT', 'RATE_LIMIT', 'UM_REQUEST_OUTCOME_UNKNOWN',
  'AUTH', 'QUOTA', 'STREAM_CLOSED', 'INVALID_TOOL_ARGUMENTS',
]) {
  assert.equal(isRetryableCode(forbidden), false, `${forbidden} must never be auto-retried`)
}
assert.equal(isRetryableCode('UM_SESSION_RENEWING'), true)
assert.equal(Object.isFrozen(UM_RETRY_POLICY), true)
assert.equal(Object.isFrozen(UM_RETRY_POLICY.backoff), true)
assert.equal(Object.isFrozen(UM_RETRYABLE_CODES), true)

const first = defaultRetryPolicy()
const second = defaultRetryPolicy()
assert.deepEqual(first, {
  mode: 'normal',
  maxRetries: 60,
  retryableCodes: ['UM_SESSION_RENEWING', 'UM_BACKEND_UNAVAILABLE', 'UM_UPSTREAM_UNREACHABLE'],
  backoff: { initialDelayMs: 3000, maxDelayMs: 3000, jitterRatio: 0 },
})
assert.notEqual(first, second)
assert.notEqual(first.retryableCodes, second.retryableCodes)
assert.notEqual(first.backoff, second.backoff)
first.retryableCodes.push('MUTATED')
assert.deepEqual(second.retryableCodes, [...UM_RETRYABLE_CODES])
assert.equal(UM_RETRY_POLICY.retryableCodes.includes('MUTATED'), false)

const legacy = Object.freeze({
  mode: 'normal', maxRetries: 2,
  retryableCodes: ['SERVER', 'RATE_LIMIT', 'UM_SESSION_RENEWING'],
})
assert.equal(isLegacyRetryPolicy(legacy), true)
assert.deepEqual(retryPolicyUpgrade(legacy), defaultRetryPolicy())
assert.deepEqual(retryPolicyUpgrade(undefined), defaultRetryPolicy())
assert.deepEqual(retryPolicyUpgrade(null), defaultRetryPolicy())
assert.equal(isLegacyRetryPolicy({ ...legacy, backoff: { initialDelayMs: 500 } }), false)
assert.equal(isLegacyRetryPolicy({ ...legacy, maxRetries: 7 }), false)
assert.equal(isLegacyRetryPolicy({ ...legacy, retryableCodes: ['SERVER'] }), false)
const custom = { mode: 'always', backoff: { initialDelayMs: 1000, maxDelayMs: 45000, jitterRatio: 0.2 } }
assert.equal(retryPolicyUpgrade(custom), undefined)
assert.equal(effectiveRetryInterval(defaultRetryPolicy()), 3000)
assert.equal(effectiveRetryInterval({ ...defaultRetryPolicy(), maxRetries: 7 }), 3000)
assert.equal(effectiveRetryInterval({ ...defaultRetryPolicy(), mode: 'always' }), null)
assert.equal(effectiveRetryInterval({ ...defaultRetryPolicy(), retryableCodes: ['SERVER'] }), null)
assert.equal(effectiveRetryInterval(null), null)

console.log('ALL PASS  retry-policy invariants')
