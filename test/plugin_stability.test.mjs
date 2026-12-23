import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test, mock } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import * as realProxy from '../lib/proxy.js'
import { readLedger } from '../lib/usage.js'

// 用量帳本會落地：把 UM_OPENCODE_HOME 指到暫存目錄，測試不碰真實的
// ~/.um-opencode/um-usage.json。
const usageHome = fs.mkdtempSync(path.join(os.tmpdir(), 'um-plugin-usage-'))
process.env.UM_OPENCODE_HOME = usageHome

let healthImpl, ensureImpl, stopImpl, stateImpl
let scheduleEnsureCalls = []
let scheduleEnsureImpl = async () => ({ ok: true, state: 'ok', tasks: [] })
// 警告會落地到 ~/.um-opencode/plugin.log；測試不能污染真的那份。
const logged = []
mock.module('../lib/plugin-log.js', { exports: { pluginLog: (...args) => logged.push(args) } })
mock.module('../lib/schedules.js', { exports: {
  ensureSchedules: (...args) => { scheduleEnsureCalls.push(args); return scheduleEnsureImpl(...args) },
  removeSchedules: async () => ({ ok: true, state: 'ok', tasks: [] }),
  readScheduleStatus: () => null,
} })
mock.module('../lib/proxy.js', { exports: {
  ...realProxy,
  health: (...args) => healthImpl(...args),
  ensureProxy: (...args) => ensureImpl(...args),
  stopProxy: (...args) => stopImpl(...args),
  readState: () => stateImpl(),
  clearState: () => {}, flushState: () => {},
} })
const { apply } = await import('../lib/index.js')
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }
function setup(config = {}) {
  const events = new Map(), effects = [], routes = []
  const ctx = { on: (e, fn) => events.set(e, fn), effect: fn => effects.push(fn), webServer: { register: route => { routes.push(route); return () => {} } } }
  apply(ctx, { idleSeconds: 1, ...config })
  return {
    stream: (next, options = { provider: 'um-genai' }) => events.get('llm/stream')(options, next),
    dispose: effects[0](),
    status: async () => { let result; await routes[0].handler({}, { writeHead() {}, end(body) { result = JSON.parse(body) } }); return result },
  }
}
function reset() {
  healthImpl = async () => false
  ensureImpl = async () => ({ ok: true, started: false, pid: 1 })
  stopImpl = async () => ({ ok: true, stopped: true, pid: 1 })
  stateImpl = () => null
  scheduleEnsureCalls = []
  scheduleEnsureImpl = async () => ({ ok: true, state: 'ok', tasks: [] })
}

test('cancelling one DSH waiter immediately releases it and does not cancel the shared wake', async () => {
  reset()
  const finish = deferred()
  ensureImpl = () => finish.promise
  const plugin = setup()
  const controller = new AbortController()
  const chunks = []
  const consume = (signal, next) => (async () => {
    for await (const chunk of plugin.stream(next, { provider: 'um-genai', signal })) chunks.push(chunk)
  })()
  let cancelledNext = false
  const cancelled = consume(controller.signal, async function* () { cancelledNext = true })
  const survivor = consume(undefined, async function* () { yield 'survived' })
  await tick()
  controller.abort()
  await cancelled
  assert.equal(cancelledNext, false)
  assert.equal(chunks[0].reason.kind, 'aborted')
  finish.resolve({ ok: true, started: false })
  await survivor
  assert.deepEqual(chunks.slice(1), ['survived'])
  await plugin.dispose()
})

test('manageSchedules runs schedule ensure once in the background; default applies stay isolated', async () => {
  reset()
  const isolated = setup({ alwaysOn: false })
  await tick(); await tick()
  assert.equal(scheduleEnsureCalls.length, 0)
  await isolated.dispose()

  reset()
  const managed = setup({ alwaysOn: false, manageSchedules: true })
  await tick(); await tick()
  assert.equal(scheduleEnsureCalls.length, 1)
  assert.equal(scheduleEnsureCalls[0][0].python !== undefined, true)
  assert.equal(scheduleEnsureCalls[0][0].home, usageHome)
  await managed.dispose()
})

test('alwaysOn in-host watchdog restarts an unhealthy proxy on its interval', async t => {
  reset()
  t.mock.timers.enable({ apis: ['setInterval'] })
  let wakes = 0
  healthImpl = async () => false
  ensureImpl = async () => {
    wakes += 1
    return { ok: true, started: wakes > 1, pid: wakes }
  }
  const plugin = setup({ alwaysOn: true, watchIntervalMs: 1000 })
  await tick(); await tick()
  assert.equal(wakes, 1)
  t.mock.timers.tick(1000)
  await tick(); await tick(); await tick()
  assert.equal(wakes, 2)
  const status = await plugin.status()
  assert.equal(status.stats.watchdogRestarts, 1)
  await plugin.dispose()
})

test('finish failure is recorded and carries the token-renewal retry delay', async () => {
  reset()
  const plugin = setup({ alwaysOn: true })
  const before = readLedger(usageHome).totals
  const iterator = plugin.stream(async function* () {
    yield { type: 'usage', usage: { outputTokens: 2 } }
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', message: '[um_session_renewing]' } } }
  })
  await iterator.next()
  const finish = (await iterator.next()).value
  assert.equal(finish.reason.failure.code, 'UM_SESSION_RENEWING')
  assert.equal(finish.reason.failure.providerRetryAfterMs, 3000)
  await iterator.next()
  await plugin.dispose()
  const after = readLedger(usageHome).totals
  assert.equal(after.failed, before.failed + 1)
  assert.equal(after.completion, before.completion + 2)
})

test('stream cut before any output is retryable; gateway 503 keeps its own retry outcome', async () => {
  reset()
  const plugin = setup({ alwaysOn: true })
  const run = async (code, message) => {
    const iterator = plugin.stream(async function* () {
      yield { type: 'finish', reason: { kind: 'error', failure: { code, message } } }
    })
    const result = (await iterator.next()).value
    await iterator.next()
    return result.reason.failure
  }
  try {
    const interrupted = await run('TRANSPORT', 'Stream ended without finish_reason')
    assert.equal(interrupted.code, 'UM_UPSTREAM_UNREACHABLE')
    assert.equal(interrupted.providerRetryAfterMs, 3000)
    assert.match(interrupted.message, /輸出任何內容前中斷/)
    const unavailable = await run('SERVER', '503 no healthy upstream')
    assert.equal(unavailable.status, 503)
    assert.equal(unavailable.code, 'UM_BACKEND_UNAVAILABLE')
    assert.equal(unavailable.providerRetryAfterMs, 3000)
    assert.match(unavailable.message, /後端暫時無可用節點/)
  } finally {
    await plugin.dispose()
  }
})

test('any failure after visible output is non-retryable even for transient codes', async () => {
  reset()
  const plugin = setup({ alwaysOn: true, watchIntervalMs: 600000 })
  const run = async (prefix, failure) => {
    const iterator = plugin.stream(async function* () {
      for (const chunk of prefix) yield chunk
      yield { type: 'finish', reason: { kind: 'error', failure } }
    })
    let result
    for await (const chunk of iterator) result = chunk
    return result.reason.failure
  }
  try {
    for (const failure of [
      { code: 'SERVER', message: 'stream broke' },
      { code: 'RATE_LIMIT', message: 'rate limited', providerRetryAfterMs: 30000 },
      { code: 'STREAM_CLOSED', message: 'stream closed' },
    ]) {
      const result = await run([{ type: 'block-start', index: 0, blockType: 'text' }, { type: 'text-delta', index: 0, text: 'partial' }], failure)
      assert.equal(result.code, 'UM_REQUEST_OUTCOME_UNKNOWN')
    }
    // A block-start or empty delta did not produce visible output; only
    // explicitly classified pre-execution failures are retryable.
    const rate = await run([{ type: 'block-start', index: 0, blockType: 'text' }, { type: 'text-delta', index: 0, text: '' }],
      { code: 'RATE_LIMIT', message: 'slow down', providerRetryAfterMs: 12000 })
    assert.equal(rate.code, 'RATE_LIMIT')
    assert.equal(rate.providerRetryAfterMs, 12000)
  } finally {
    await plugin.dispose()
  }
})

test('zero-output stream drops and not-dispatched 502 retry; output stays outcome-unknown', async () => {
  reset()
  const plugin = setup({ alwaysOn: true, watchIntervalMs: 600000 })
  const run = async (message, prefix = []) => {
    const iterator = plugin.stream(async function* () {
      for (const chunk of prefix) yield chunk
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', status: 502, message } } }
    })
    let value
    for await (const chunk of iterator) value = chunk
    return value.reason.failure
  }
  try {
    const safe = await run('[um_request_not_dispatched] Upstream request failed before dispatch: connect refused')
    assert.equal(safe.code, 'UM_UPSTREAM_UNREACHABLE')
    assert.equal(safe.providerRetryAfterMs, 3000)
    const ambiguous = await run('502 Upstream request failed: gateway said bad gateway')
    assert.equal(ambiguous.code, 'SERVER')
    const unknown = await run('[um_request_outcome_unknown] UM interrupted the request after dispatch.')
    assert.equal(unknown.code, 'UM_UPSTREAM_UNREACHABLE')
    assert.equal(unknown.providerRetryAfterMs, 3000)
    const afterBlockStart = await run('Stream ended without finish_reason', [
      { type: 'block-start', index: 0, blockType: 'reasoning' },
    ])
    assert.equal(afterBlockStart.code, 'UM_UPSTREAM_UNREACHABLE')
    const afterOutput = await run('[um_request_outcome_unknown] UM interrupted the request after dispatch.', [
      { type: 'reasoning-delta', index: 0, text: 'partial reasoning' },
    ])
    assert.equal(afterOutput.code, 'UM_REQUEST_OUTCOME_UNKNOWN')
  } finally {
    await plugin.dispose()
  }
})

test('startup cleanup yields to a new request and cannot stop its active stream', async () => {
  reset()
  const probe = deferred(), release = deferred(), entered = deferred()
  let stops = 0
  healthImpl = () => probe.promise
  stopImpl = async () => { stops++; return { ok: true, stopped: true } }
  const plugin = setup()
  const consume = (async () => { for await (const value of plugin.stream(() => (async function* () { entered.resolve(); await release.promise; yield 'ok' })())) {} })()
  probe.resolve(true)
  await entered.promise
  assert.equal(stops, 0)
  await plugin.dispose()
  assert.equal(stops, 0, 'dispose must wait until the active stream finishes')
  release.resolve()
  await consume
  assert.equal(stops, 1)
})

test('request arriving during idle stop waits for stop before waking', async t => {
  reset()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stop = deferred(), entered = deferred()
  let wakes = 0
  ensureImpl = async () => { wakes++; return { ok: true, started: false } }
  const plugin = setup()
  for await (const value of plugin.stream(() => (async function* () { yield 'first' })())) {}
  stopImpl = () => { entered.resolve(); return stop.promise }
  t.mock.timers.tick(1000)
  await entered.promise
  const iterator = plugin.stream(() => (async function* () { yield 'second' })())
  const request = iterator.next()
  await tick()
  assert.equal(wakes, 1)
  stop.resolve({ ok: true, stopped: true })
  assert.deepEqual(await request, { value: 'second', done: false })
  assert.equal(wakes, 2)
  // Close the iterator so its finally block releases the active request.
  stopImpl = async () => ({ ok: true, stopped: true })
  await iterator.return()
  await plugin.dispose()
})

test('disposed lazy generator cannot wake a proxy or rearm a timer', async () => {
  reset()
  let wakes = 0
  ensureImpl = async () => { wakes++ }
  const plugin = setup()
  const lazy = plugin.stream(() => (async function* () { yield 1 })())
  await plugin.dispose()
  await assert.rejects(lazy.next(), /disposed/)
  assert.equal(wakes, 0)
  assert.equal((await plugin.status()).idleTimerArmed, false)
})

test('idle stop failures rearm cleanup and preserve diagnostic errors', async t => {
  reset()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const plugin = setup()
  for await (const value of plugin.stream(() => (async function* () { yield 1 })())) {}
  stopImpl = async () => ({ ok: false, stopped: false, reason: 'process-still-running' })
  t.mock.timers.tick(1000)
  await tick()
  const status = await plugin.status()
  assert.equal(status.idleTimerArmed, true)
  assert.match(status.lastError, /process-still-running/)
  stopImpl = async () => ({ ok: true, stopped: true })
  await plugin.dispose()
})

test('explicit provider overrides default matching and invalid idle settings fail early', async () => {
  reset()
  const plugin = setup({ provider: 'custom' })
  const sentinel = {}
  assert.equal(plugin.stream(() => sentinel), sentinel)
  await plugin.dispose()
  for (const config of [{ idleSeconds: 'bad' }, { idleMinutes: Infinity }, { idleMinutes: 999999, idleSeconds: null }]) assert.throws(() => setup(config))
})

test('a warning is also written to the plugin log, not just the console', async t => {
  reset()
  logged.length = 0
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const plugin = setup()
  for await (const value of plugin.stream(() => (async function* () { yield 1 })())) {}
  stopImpl = async () => ({ ok: false, stopped: false, reason: 'process-still-running' })
  t.mock.timers.tick(1000)
  await tick()
  assert.equal(logged.length, 1)
  assert.equal(logged[0][1], 'warn')
  assert.match(logged[0][2], /idle stop incomplete/)
  stopImpl = async () => ({ ok: true, stopped: true })
  await plugin.dispose()
})

test('串流的 usage 與回傳模型會被記進用量帳本', async () => {
  reset()
  const before = readLedger(usageHome).totals
  const plugin = setup()
  const chunks = [
    { type: 'text', text: 'hi' },
    { type: 'usage', usage: { prompt_tokens: 10, completion_tokens: 5 } },
    { type: 'finish', replayState: { response: { responseModel: 'DeepSeek-V4.1-Flash' } } },
  ]
  for await (const value of plugin.stream(() => (async function* () { for (const chunk of chunks) yield chunk })())) {}
  await plugin.dispose()

  const ledger = readLedger(usageHome)
  assert.equal(ledger.totals.requests, before.requests + 1)
  assert.equal(ledger.totals.prompt, before.prompt + 10)
  assert.equal(ledger.totals.completion, before.completion + 5)
  assert.equal(ledger.totals.total, before.total + 15)
  assert.equal(ledger.byModel['DeepSeek-V4.1-Flash'].total, 15)
})

test('串流拋錯記成 failed，但 usage 仍然算進帳本', async () => {
  reset()
  const before = readLedger(usageHome).totals
  const plugin = setup()
  const iterator = plugin.stream(() => (async function* () {
    yield { type: 'usage', usage: { prompt_tokens: 2, completion_tokens: 0 } }
    throw new Error('upstream exploded')
  })())
  await assert.rejects(async () => {
    for await (const value of iterator) void value
  }, /upstream exploded/)
  await plugin.dispose()

  const totals = readLedger(usageHome).totals
  assert.equal(totals.requests, before.requests + 1)
  assert.equal(totals.failed, before.failed + 1)
  assert.equal(totals.prompt, before.prompt + 2)
})
