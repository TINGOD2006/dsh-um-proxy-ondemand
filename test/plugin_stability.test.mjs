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
// 警告會落地到 ~/.um-opencode/plugin.log；測試不能污染真的那份。
const logged = []
mock.module('../lib/plugin-log.js', { exports: { pluginLog: (...args) => logged.push(args) } })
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
}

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
  const before = readLedger(usageHome).totals.requests
  const plugin = setup()
  const chunks = [
    { type: 'text', text: 'hi' },
    { type: 'usage', usage: { prompt_tokens: 10, completion_tokens: 5 } },
    { type: 'finish', replayState: { response: { responseModel: 'DeepSeek-V4.1-Flash' } } },
  ]
  for await (const value of plugin.stream(() => (async function* () { for (const chunk of chunks) yield chunk })())) {}
  await plugin.dispose()

  const ledger = readLedger(usageHome)
  assert.equal(ledger.totals.requests, before + 1)
  assert.equal(ledger.totals.prompt, 10)
  assert.equal(ledger.totals.completion, 5)
  assert.equal(ledger.totals.total, 15)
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
