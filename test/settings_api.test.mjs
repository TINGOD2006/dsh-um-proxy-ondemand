/**
 * 設定頁宿主端（lib/settings-api.js）的單元測試。
 *
 * 這裡全部用假的 ctx：`webServer.register` 收下路由、`configEditor` /
 * `credentials` 由測試自己捏出來，所以不需要真的 DSH、也不會碰到 profile。
 * 唯一會碰檔案系統的是 token 解析那兩條，若沙箱不給寫就自動略過。
 *
 * 用法： node --test test/settings_api.test.mjs
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

import {
  API_PREFIX,
  FIELD_SPECS,
  LLM_ENTRY_NAME,
  ensureProvider,
  findEntry,
  mergeProviderDefaults,
  modelsSyncOutcome,
  parseSettingsPatch,
  providerDefaults,
  readProvider,
  readSettings,
  pythonForCli,
  registerSettingsApi,
  settingDefaults,
  tokenInfo,
  upgradeProviderSettings,
} from '../lib/settings-api.js'
import {
  UM_PROVIDER_TIMEOUT_MS,
  UM_RETRYABLE_CODES,
  UM_STREAM_IDLE_TIMEOUT_MS,
  defaultRetryPolicy,
  isLegacyRetryPolicy,
  retryPolicyUpgrade,
} from '../lib/retry-policy.js'
import { emptyLedger, recordRequest } from '../lib/usage.js'

const ENTRY_ID = 'dsh-um-proxy-ondemand'

/** 假請求：把 JSON 內文變成可讀串流。 */
function fakeRequest(method, url, body) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]
  const req = Readable.from(chunks)
  req.method = method
  req.url = url
  return req
}

/** 假回應：只記下狀態碼與 JSON 內容。 */
function fakeResponse() {
  return {
    status: null,
    headers: null,
    body: null,
    writableEnded: false,
    writeHead(status, headers) {
      this.status = status
      this.headers = headers
    },
    end(body) {
      this.body = body ? JSON.parse(body) : null
      this.writableEnded = true
    },
  }
}

/** 假 loader 條目。 */
function fakeEntry(id = ENTRY_ID) {
  return { options: { id, name: id }, fiber: null, ctx: null }
}

/** 假 configEditor。edit 會把結果留下來，讓連續兩次 edit 看到彼此的結果。 */
function fakeEditor(options = {}) {
  const calls = []
  const entry = options.entry ?? fakeEntry()
  const rows = options.rows ?? [{ entry, inherited: { port: 8788, alwaysOn: true }, override: {} }]
  let state = options.base ?? { port: 8788, alwaysOn: true }
  return {
    calls,
    entry,
    entries: () => (options.noEntries ? [] : [entry]),
    configuration: () => rows,
    edit: async (target, change) => {
      const next = change(state, {})
      state = next
      calls.push({ target, next })
    },
  }
}

/** 假 credentials 服務。 */
function fakeCredentials(describeResult = { configured: true, writable: true, source: 'store' }) {
  const sets = []
  return {
    sets,
    describe: async () => describeResult,
    set: async (ref, value) => {
      sets.push([ref, value])
    },
  }
}

/** 掛上 API，回傳可直接呼叫的路由。 */
function mount(ctx, options) {
  const registered = []
  ctx.webServer = {
    register: (route) => {
      registered.push(route)
      return () => {}
    },
  }
  const dispose = registerSettingsApi(ctx, options)
  return { route: registered[0], dispose, registered }
}

/** 呼叫一次 API。 */
async function call(route, method, subPath, body) {
  const res = fakeResponse()
  await route.handler(fakeRequest(method, API_PREFIX + subPath, body), res)
  await new Promise((resolve) => setImmediate(resolve))
  return res
}

// 刻意不用任何真實路徑：這些測試全部走假的 ctx，不該假設機器上裝了什麼。
const fakeHome = path.join(os.tmpdir(), 'um-test-home')
const baseCfg = {
  port: 8788,
  python: path.join(fakeHome, 'pythonw.exe'),
  script: path.join(fakeHome, 'um_opencode_setup.py'),
  logFile: path.join(fakeHome, 'proxy.log'),
  stateFile: path.join(fakeHome, 'ondemand-8788.state.json'),
  startupTimeoutMs: 20000,
}

const baseOptions = {
  cfg: { ...baseCfg, alwaysOn: true },
  snapshot: async () => ({ ok: true, running: true, pid: 4242, port: 8788, stats: { requests: 3 } }),
  home: path.join(os.tmpdir(), 'um-home-does-not-exist'),
}

// ── 狀態 ──────────────────────────────────────────────────────────────────

test('GET /status 在沒有 configEditor / credentials 時仍然回得出東西', async () => {
  const ctx = { logger: { warn() {} } }
  const { route } = mount(ctx, baseOptions)
  const res = await call(route, 'GET', '/status')

  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.widget, ENTRY_ID)
  assert.equal(res.body.host.api, API_PREFIX)
  assert.equal(res.body.status.running, true)
  assert.equal(res.body.status.pid, 4242)
  // 服務缺席要老實說，而不是假裝已設定
  assert.equal(res.body.key.available, false)
  assert.equal(res.body.key.configured, false)
  assert.equal(res.body.account.configured, false)
  assert.equal(res.body.token.present, false)
  assert.equal(res.body.settings.current.port, 8788)
  assert.equal(res.body.settings.current.alwaysOn, true)
  assert.equal(res.body.settings.fields.length, FIELD_SPECS.length)
})

test('GET /status 帶 credentials 時回報已設定與可寫狀態', async () => {
  const credentials = fakeCredentials({ configured: true, writable: false, source: 'environment' })
  const { route } = mount({ credentials }, baseOptions)
  const res = await call(route, 'GET', '/status')

  assert.equal(res.status, 200)
  assert.equal(res.body.key.available, true)
  assert.equal(res.body.key.configured, true)
  assert.equal(res.body.key.writable, false)
  assert.equal(res.body.key.source, 'environment')
})

test('GET /status 會把 profile patch 的覆寫值疊上去並標記哪些是自訂的', async () => {
  const editor = fakeEditor({
    rows: [{ entry: fakeEntry(), inherited: { port: 8788 }, override: { idleMinutes: 5 } }],
  })
  const { route } = mount({ configEditor: editor }, baseOptions)
  const res = await call(route, 'GET', '/status')

  assert.equal(res.body.settings.current.port, 8788)
  assert.equal(res.body.settings.current.idleMinutes, 5)
  assert.deepEqual(res.body.settings.overridden, ['idleMinutes'])
})

// ── 一般設定 ──────────────────────────────────────────────────────────────

test('GET /settings 回傳目前值、預設值與欄位表', async () => {
  const editor = fakeEditor()
  const { route } = mount({ configEditor: editor }, baseOptions)
  const res = await call(route, 'GET', '/settings')

  assert.equal(res.status, 200)
  assert.equal(res.body.current.port, 8788)
  assert.deepEqual(res.body.defaults, settingDefaults())
  assert.deepEqual(
    res.body.fields.map((field) => field.key),
    FIELD_SPECS.map((spec) => spec.key),
  )
})

test('POST /settings 只送出變更的鍵，空白字串代表刪掉覆寫', async () => {
  const editor = fakeEditor()
  const { route } = mount({ configEditor: editor }, baseOptions)
  const res = await call(route, 'POST', '/settings', { values: { idleMinutes: 5, provider: '' } })

  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(editor.calls.length, 1)
  const next = editor.calls[0].next
  assert.equal(next.idleMinutes, 5)
  assert.equal('provider' in next, false)
  assert.deepEqual(res.body.saved.sort(), ['idleMinutes', 'provider'])
})

test('POST /settings 型別或範圍不對就 400，且完全不碰 editor', async () => {
  const editor = fakeEditor()
  const { route } = mount({ configEditor: editor }, baseOptions)

  const bad = await call(route, 'POST', '/settings', { values: { port: 70000 } })
  assert.equal(bad.status, 400)
  assert.match(bad.body.error, /port/)

  const notInteger = await call(route, 'POST', '/settings', { values: { port: '8O88' } })
  assert.equal(notInteger.status, 400)

  const unknown = await call(route, 'POST', '/settings', { values: { nope: 1 } })
  assert.equal(unknown.status, 400)
  assert.match(unknown.body.error, /不認得/)

  const empty = await call(route, 'POST', '/settings', { values: {} })
  assert.equal(empty.status, 400)

  assert.equal(editor.calls.length, 0)
})

test('POST /settings 在沒有 configEditor 時回 503 而不是炸掉', async () => {
  const { route } = mount({}, baseOptions)
  const res = await call(route, 'POST', '/settings', { values: { idleMinutes: 5 } })

  assert.equal(res.status, 503)
  assert.equal(res.body.ok, false)
  assert.match(res.body.error, /configEditor/)
})

test('POST /settings 找不到條目時回 503', async () => {
  const editor = fakeEditor({ noEntries: true })
  const { route } = mount({ configEditor: editor }, baseOptions)
  const res = await call(route, 'POST', '/settings', { values: { idleMinutes: 5 } })

  assert.equal(res.status, 503)
  assert.equal(editor.calls.length, 0)
})

// ── 帳密 ──────────────────────────────────────────────────────────────────

test('POST /account 缺密碼就 400，不會去 spawn 子行程', async () => {
  const { route } = mount({}, baseOptions)
  const res = await call(route, 'POST', '/account', { username: 'someone' })

  assert.equal(res.status, 400)
  assert.match(res.body.error, /密碼/)
})

test('POST /account 帳號含定位字元會被擋下', async () => {
  const { route } = mount({}, baseOptions)
  const res = await call(route, 'POST', '/account', { username: 'a\tb', password: 'secret' })

  assert.equal(res.status, 400)
})

test('POST /account 找不到腳本時回 500 並說明是哪個路徑', async () => {
  const options = { ...baseOptions, cfg: { ...baseOptions.cfg, script: path.join(os.tmpdir(), 'no-such-setup.py') } }
  const { route } = mount({}, options)
  const res = await call(route, 'POST', '/account', { username: 'someone', password: 'secret' })

  assert.equal(res.status, 500)
  assert.match(res.body.error, /找不到腳本/)
})

// ── 金鑰 ──────────────────────────────────────────────────────────────────

test('POST /api-key 只同步與代理檔案相同的值', async t => {
  const credentials = fakeCredentials({ configured: false, writable: true })
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'um-key-test-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  fs.writeFileSync(path.join(home, 'local-api-key'), 'abc123')
  const { route } = mount({ credentials }, { ...baseOptions, home })
  const mismatch = await call(route, 'POST', '/api-key', { value: 'wrong' })
  assert.equal(mismatch.status, 409)
  assert.deepEqual(credentials.sets, [])
  const res = await call(route, 'POST', '/api-key', { value: '  abc123  ' })

  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.deepEqual(credentials.sets, [['UM_GENAI_API_KEY', 'abc123']])
  const imported = await call(route, 'POST', '/api-key', { useLocalKey: true })
  assert.equal(imported.status, 200)
  assert.equal(JSON.stringify(imported.body).includes('abc123'), false)
})

test('POST /api-key 空值 400、唯讀 409、無服務 503', async () => {
  const writable = fakeCredentials({ configured: false, writable: true })
  const a = mount({ credentials: writable }, baseOptions)
  const empty = await call(a.route, 'POST', '/api-key', { value: '   ' })
  assert.equal(empty.status, 400)
  assert.equal(writable.sets.length, 0)

  const readonly = fakeCredentials({ configured: true, writable: false, source: 'environment' })
  const b = mount({ credentials: readonly }, baseOptions)
  const conflict = await call(b.route, 'POST', '/api-key', { value: 'abc123' })
  assert.equal(conflict.status, 409)
  assert.match(conflict.body.error, /UM_GENAI_API_KEY/)
  assert.equal(readonly.sets.length, 0)

  const c = mount({}, baseOptions)
  const missing = await call(c.route, 'POST', '/api-key', { value: 'abc123' })
  assert.equal(missing.status, 503)
})

// ── 路由與錯誤 ────────────────────────────────────────────────────────────

test('不認得的路徑 404，認得但方法不對 405', async () => {
  const { route } = mount({}, baseOptions)

  const missing = await call(route, 'GET', '/nope')
  assert.equal(missing.status, 404)

  const wrongMethod = await call(route, 'GET', '/account')
  assert.equal(wrongMethod.status, 405)
})

test('壞掉的 JSON 回 400 而不是讓 handler 拋錯', async () => {
  const { route } = mount({}, baseOptions)
  const res = fakeResponse()
  const req = Readable.from([Buffer.from('{not json', 'utf8')])
  req.method = 'POST'
  req.url = API_PREFIX + '/settings'
  await route.handler(req, res)
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(res.status, 400)
  assert.equal(res.body.ok, false)
})

test('超大內文回 413', async () => {
  const { route } = mount({}, baseOptions)
  const res = fakeResponse()
  const huge = Buffer.alloc(70 * 1024, 0x61)
  const req = Readable.from([huge])
  req.method = 'POST'
  req.url = API_PREFIX + '/settings'
  await route.handler(req, res)
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(res.status, 413)
})

test('registerSettingsApi 回傳可呼叫的 disposer，且只註冊一條前綴路由', async () => {
  const ctx = {}
  const { route, dispose, registered } = mount(ctx, baseOptions)

  assert.equal(registered.length, 1)
  assert.equal(route.kind, 'prefix')
  assert.equal(route.path, API_PREFIX)
  assert.equal(typeof dispose, 'function')
  assert.doesNotThrow(() => dispose())
})

// ── 純函式 ────────────────────────────────────────────────────────────────

test('parseSettingsPatch：布林值接受 true/false 與字串形式', () => {
  assert.deepEqual(parseSettingsPatch({ values: { alwaysOn: false } }), { alwaysOn: false })
  assert.deepEqual(parseSettingsPatch({ values: { alwaysOn: 'true' } }), { alwaysOn: true })
  assert.throws(() => parseSettingsPatch({ values: { alwaysOn: 'maybe' } }), /只能是 true 或 false/)
})

test('parseSettingsPatch：整數欄位拒絕小數與非數字，字串欄位拒絕換行', () => {
  assert.throws(() => parseSettingsPatch({ values: { idleMinutes: 1.5 } }), /整數/)
  assert.throws(() => parseSettingsPatch({ values: { idleMinutes: 'abc' } }), /整數/)
  assert.throws(() => parseSettingsPatch({ values: { provider: 'a\nb' } }), /換行/)
  assert.deepEqual(parseSettingsPatch({ values: { idleMinutes: 0 } }), { idleMinutes: 0 })
})

test('parseSettingsPatch：空白字串＝刪掉覆寫（值是 undefined）', () => {
  const patch = parseSettingsPatch({ values: { python: '   ' } })
  assert.equal('python' in patch, true)
  assert.equal(patch.python, undefined)
})

test('pythonForCli 把 pythonw.exe 換成 python.exe，其餘原樣', () => {
  assert.equal(pythonForCli({ python: 'C:\\Tools\\Python312\\pythonw.exe' }), 'C:\\Tools\\Python312\\python.exe')
  assert.equal(pythonForCli({ python: 'C:\\Tools\\Python312\\python.exe' }), 'C:\\Tools\\Python312\\python.exe')
  assert.equal(pythonForCli({ python: '/usr/bin/python3' }), '/usr/bin/python3')
  assert.equal(pythonForCli({}), 'python')
})

test('readSettings / findEntry 在完全沒有服務時給出預設值', () => {
  const settings = readSettings({}, { cfg: { port: 9000 } })
  assert.equal(settings.current.port, 9000)
  assert.equal(settings.current.alwaysOn, false)
  assert.deepEqual(settings.overridden, [])
  assert.equal(findEntry({}, null), null)
})

test('tokenInfo：沒有檔案就是沒有', () => {
  assert.deepEqual(tokenInfo(path.join(os.tmpdir(), 'no-such-token-file')), { present: false })
})

test('tokenInfo 會解析 JWT 的 exp', async (t) => {
  const dir = path.join(os.tmpdir(), 'umpod-token-' + process.pid)
  const file = path.join(dir, 'upstream-token')
  const payload = Buffer.from(JSON.stringify({ exp: 4102444800 }), 'utf8').toString('base64url')
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(file, `header.${payload}.sig`, 'utf8')
  } catch {
    t.skip('沙箱不允許寫入暫存目錄')
    return
  }
  try {
    const info = tokenInfo(file)
    assert.equal(info.present, true)
    assert.equal(info.expired, false)
    assert.equal(info.expiresAt, 4102444800 * 1000)
    assert.ok(info.remainingMs > 0)
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* 清不掉就算了 */
    }
  }
})

// ── um-genai provider ─────────────────────────────────────────────────────

/** 假 configEditor，額外掛上 llm-pi-ai 條目（provider 要寫在它底下）。 */
function fakeEditorWithLlm(options = {}) {
  const editor = fakeEditor(options)
  const llmEntry = options.llmEntry ?? {
    options: { id: 'llm-pi-ai', name: LLM_ENTRY_NAME },
    fiber: null,
    ctx: null,
  }
  const all = options.noLlmEntry ? [editor.entry] : [editor.entry, llmEntry]
  editor.entries = () => all
  editor.llmEntry = llmEntry
  return editor
}

test('providerDefaults 跟著埠號走，並沿用同一把金鑰參照', () => {
  const defaults = providerDefaults({ port: 9123 })
  assert.equal(defaults.baseURL, 'http://127.0.0.1:9123/v1')
  assert.equal(defaults.apiKeyEnv, 'UM_GENAI_API_KEY')
  assert.equal(defaults.api, 'openai-completions')
  assert.deepEqual(defaults.models, [])
  assert.equal(defaults.headers['X-UM-Retry-Owner'], 'dsh')
  assert.equal(defaults.retryPolicy.mode, 'normal')
  assert.equal(defaults.retryPolicy.maxRetries, 60)
  assert.deepEqual(defaults.retryPolicy.retryableCodes, [...UM_RETRYABLE_CODES])
  assert.deepEqual(defaults.retryPolicy.backoff, { initialDelayMs: 3000, maxDelayMs: 3000, jitterRatio: 0 })
  assert.equal(defaults.streamIdleTimeoutMs, UM_STREAM_IDLE_TIMEOUT_MS)
  assert.equal(defaults.timeoutMs, UM_PROVIDER_TIMEOUT_MS)
  assert.ok(!defaults.retryPolicy.retryableCodes.includes('UM_REQUEST_OUTCOME_UNKNOWN'))
  assert.ok(!defaults.retryPolicy.retryableCodes.includes('RATE_LIMIT'))
  // 沒有 port 時退回預設埠，而不是 undefined
  assert.equal(providerDefaults({}).baseURL, 'http://127.0.0.1:8788/v1')
})

test('readProvider：沒有 configEditor 時什麼都不假裝', () => {
  const provider = readProvider({})
  assert.deepEqual(provider, { entry: false, configured: false, models: 0, baseURL: null })
})

test('readProvider：patch 裡有 provider 就回報設定與模型數', () => {
  const editor = fakeEditorWithLlm()
  editor.configuration = () => [
    {
      entry: editor.llmEntry,
      inherited: {},
      override: {
        providers: {
          'um-genai': { baseURL: 'http://127.0.0.1:8788/v1', models: [{ id: 'a' }, { id: 'b' }] },
        },
      },
    },
  ]
  const provider = readProvider({ get: (name) => (name === 'configEditor' ? editor : undefined) })
  assert.equal(provider.entry, true)
  assert.equal(provider.configured, true)
  assert.equal(provider.models, 2)
  assert.equal(provider.baseURL, 'http://127.0.0.1:8788/v1')
})

test('ensureProvider：沒有 configEditor 時丟 503', async () => {
  await assert.rejects(() => ensureProvider({}, { port: 8788 }), (err) => {
    assert.equal(err.status, 503)
    assert.match(err.message, /configEditor/)
    return true
  })
})

test('ensureProvider：沒有 llm-pi-ai 條目時丟 503', async () => {
  const editor = fakeEditorWithLlm({ noLlmEntry: true })
  await assert.rejects(
    () => ensureProvider({ get: (name) => (name === 'configEditor' ? editor : undefined) }, { port: 8788 }),
    (err) => {
      assert.equal(err.status, 503)
      assert.match(err.message, /llm-pi-ai/)
      return true
    },
  )
})

test('ensureProvider：第一次建立會寫進 providers.um-genai', async () => {
  const editor = fakeEditorWithLlm()
  const ctx = { get: (name) => (name === 'configEditor' ? editor : undefined) }
  const result = await ensureProvider(ctx, { port: 9123 }, [{ id: 'a', name: 'A' }])

  assert.equal(result.created, true)
  assert.equal(editor.calls.length, 1)
  assert.equal(editor.calls[0].target, editor.llmEntry)
  const written = editor.calls[0].next
  assert.equal(written.providers['um-genai'].baseURL, 'http://127.0.0.1:9123/v1')
  assert.equal(written.providers['um-genai'].displayName, 'UM GenAI (local proxy)')
  assert.deepEqual(written.providers['um-genai'].models, [{ id: 'a', name: 'A' }])
  assert.equal(written.providers['um-genai'].headers['X-UM-Retry-Owner'], 'dsh')
  assert.equal(written.providers['um-genai'].retryPolicy.maxRetries, 60)
  assert.equal(written.providers['um-genai'].streamIdleTimeoutMs, 1800000)
  assert.equal(written.providers['um-genai'].timeoutMs, 3600000)
})

test('ensureProvider：已經有 provider 時不覆寫使用者調過的值', async () => {
  const editor = fakeEditorWithLlm()
  editor.edit = async (target, change) => {
    const next = change(
      { providers: { 'um-genai': { displayName: '我的名字', models: [{ id: 'x' }] } } },
      {},
    )
    editor.calls.push({ target, next })
  }
  const ctx = { get: (name) => (name === 'configEditor' ? editor : undefined) }
  const result = await ensureProvider(ctx, { port: 8788 })

  assert.equal(result.created, false)
  const provider = editor.calls[0].next.providers['um-genai']
  assert.equal(provider.displayName, '我的名字')
  assert.deepEqual(provider.models, [{ id: 'x' }])
  // 缺的鍵要補上
  assert.equal(provider.apiKeyEnv, 'UM_GENAI_API_KEY')
  assert.equal(provider.baseURL, 'http://127.0.0.1:8788/v1')
})

test('ensureProvider：保留 llm-pi-ai 上其他 provider', async () => {
  const editor = fakeEditorWithLlm()
  editor.edit = async (target, change) => {
    editor.calls.push({
      target,
      next: change({ providers: { other: { baseURL: 'http://x' } } }, {}),
    })
  }
  const ctx = { get: (name) => (name === 'configEditor' ? editor : undefined) }
  await ensureProvider(ctx, { port: 8788 }, [{ id: 'a', name: 'A' }])
  const providers = editor.calls[0].next.providers
  assert.deepEqual(providers.other, { baseURL: 'http://x' })
  assert.ok(providers['um-genai'])
})

test('mergeProviderDefaults upgrades only the legacy plugin policy and keeps custom values', () => {
  const legacy = {
    baseURL: 'http://127.0.0.1:8788/v1',
    headers: { 'X-UM-Retry-Owner': 'dsh', 'X-Custom': 'yes' },
    retryPolicy: { mode: 'normal', maxRetries: 2, retryableCodes: ['SERVER', 'RATE_LIMIT', 'UM_SESSION_RENEWING'] },
  }
  assert.equal(isLegacyRetryPolicy(legacy.retryPolicy), true)
  assert.equal(isLegacyRetryPolicy(defaultRetryPolicy()), false)
  const upgraded = mergeProviderDefaults(legacy, providerDefaults({ port: 8788 }))
  assert.equal(upgraded.retryPolicy.maxRetries, 60)
  assert.deepEqual(upgraded.retryPolicy.backoff, { initialDelayMs: 3000, maxDelayMs: 3000, jitterRatio: 0 })
  assert.equal(upgraded.headers['X-Custom'], 'yes')
  assert.equal(upgraded.streamIdleTimeoutMs, UM_STREAM_IDLE_TIMEOUT_MS)
  assert.equal(upgraded.timeoutMs, UM_PROVIDER_TIMEOUT_MS)

  const custom = {
    baseURL: 'http://127.0.0.1:8788/v1',
    retryPolicy: { mode: 'normal', maxRetries: 7, retryableCodes: ['SERVER'], backoff: { initialDelayMs: 1000, maxDelayMs: 5000, jitterRatio: 0.1 } },
    streamIdleTimeoutMs: 123456,
    timeoutMs: 654321,
  }
  assert.equal(retryPolicyUpgrade(custom.retryPolicy), undefined)
  const kept = mergeProviderDefaults(custom, providerDefaults({ port: 8788 }))
  assert.deepEqual(kept.retryPolicy, custom.retryPolicy)
  assert.equal(kept.streamIdleTimeoutMs, 123456)
  assert.equal(kept.timeoutMs, 654321)
})

test('mergeProviderDefaults does not inject local-proxy policy into a custom baseURL', () => {
  const external = { baseURL: 'https://example.test/v1', models: [{ id: 'm' }] }
  const merged = mergeProviderDefaults(external, providerDefaults({ port: 8788 }))
  assert.equal(merged.baseURL, 'https://example.test/v1')
  assert.equal('headers' in merged, false)
  assert.equal('retryPolicy' in merged, false)
  assert.equal('streamIdleTimeoutMs' in merged, false)
  assert.equal('timeoutMs' in merged, false)
})

test('upgradeProviderSettings upgrades a legacy local provider once and preserves custom policy', async () => {
  const llm = fakeEntry('llm-pi-ai')
  llm.options.name = LLM_ENTRY_NAME
  let state = {
    providers: {
      other: { baseURL: 'http://other' },
      'um-genai': {
        baseURL: 'http://127.0.0.1:8788/v1',
        displayName: 'mine',
        models: [{ id: 'm' }],
        retryPolicy: { mode: 'normal', maxRetries: 2, retryableCodes: ['SERVER', 'RATE_LIMIT', 'UM_SESSION_RENEWING'] },
      },
    },
  }
  let writes = 0
  const editor = {
    entries: () => [llm],
    configuration: () => [{ entry: llm, override: state }],
    edit: async (_entry, change) => {
      writes += 1
      state = change(state)
    },
  }
  const ctx = { get: (name) => (name === 'configEditor' ? editor : undefined) }
  const first = await upgradeProviderSettings(ctx, { port: 8788 })
  assert.deepEqual(first, { updated: true, reason: 'upgraded' })
  assert.equal(state.providers['um-genai'].retryPolicy.maxRetries, 60)
  assert.equal(state.providers['um-genai'].displayName, 'mine')
  assert.deepEqual(state.providers.other, { baseURL: 'http://other' })
  const second = await upgradeProviderSettings(ctx, { port: 8788 })
  assert.equal(second.updated, false)
  assert.equal(writes, 1)

  // A custom policy is left untouched.
  state.providers['um-genai'].retryPolicy = { mode: 'normal', maxRetries: 7, retryableCodes: ['SERVER'] }
  const custom = await upgradeProviderSettings(ctx, { port: 8788 })
  assert.equal(custom.updated, false)
  assert.equal(writes, 1)
})

test('readProvider exposes retry and timeout summary without leaking custom values', () => {
  const editor = fakeEditorWithLlm()
  editor.configuration = () => [{
    entry: editor.llmEntry,
    override: {
      providers: {
        'um-genai': {
          baseURL: 'http://127.0.0.1:8788/v1',
          models: [{ id: 'a', input: ['text'] }],
          retryPolicy: defaultRetryPolicy(),
          streamIdleTimeoutMs: 1800000,
          timeoutMs: 3600000,
        },
      },
    },
  }]
  const provider = readProvider({ get: (name) => (name === 'configEditor' ? editor : undefined) })
  assert.equal(provider.retry.intervalMs, 3000)
  assert.equal(provider.retry.maxRetries, 60)
  assert.equal(provider.retry.windowMs, 180000)
  assert.equal(provider.retry.upgradeRequired, false)
  assert.equal(provider.streamIdleTimeoutMs, 1800000)
  assert.equal(provider.timeoutMs, 3600000)
})

test('GET /status exposes cached schedule status without spawning; POST schedule routes use injected service', async () => {
  const cached = { state: 'attention', tasks: [{ id: 'renew', name: 'UMGenAIProxy-Renew', status: 'missing' }] }
  const calls = []
  const ctx = { logger: { warn() {} } }
  const { route } = mount(ctx, {
    ...baseOptions,
    readSchedules: () => cached,
    ensureSchedules: async (options) => { calls.push(['ensure', options]); return { ok: true, state: 'ok', tasks: [] } },
    removeSchedules: async (options) => { calls.push(['remove', options]); return { ok: true, state: 'ok', tasks: [] } },
  })
  const status = await call(route, 'GET', '/status')
  assert.deepEqual(status.body.schedules, cached)
  assert.equal(calls.length, 0)
  const ensured = await call(route, 'POST', '/schedules/ensure', {})
  assert.equal(ensured.status, 200)
  assert.equal(ensured.body.ok, true)
  const removed = await call(route, 'POST', '/schedules/remove', {})
  assert.equal(removed.status, 200)
  assert.deepEqual(calls.map(call => call[0]), ['ensure', 'remove'])
  assert.equal(calls[0][1].home, baseOptions.home)
  const badMethod = await call(route, 'GET', '/schedules/ensure')
  assert.equal(badMethod.status, 405)
})

test('GET /status forwards the live session snapshot for the recovery card', async () => {
  const gateway = {
    state: 'login_required',
    verifiedAt: 123456,
    session: { phase: 'login_required', renewing: false, loginRequired: true, attempt: 0, owner: 'manual', lastError: 'sign_in_failed' },
  }
  const { route } = mount({ logger: { warn() {} } }, {
    ...baseOptions,
    gatewayStatus: async () => gateway,
  })
  const res = await call(route, 'GET', '/status')
  assert.deepEqual(res.body.gateway, gateway)
})

test('POST /relogin 可在背景 campaign 進行中接管；可見登入已在跑時才拒絕', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'um-relogin-test-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const calls = []
  const ctx = { logger: { warn() {} } }
  const { route } = mount(ctx, {
    ...baseOptions,
    home,
    gatewayStatus: async () => ({ state: 'login_required', session: null }),
    startVisibleLogin: async (cfg, targetHome) => {
      calls.push({ cfg, targetHome })
      return { started: true, timeoutSeconds: 170 }
    },
  })
  const started = await call(route, 'POST', '/relogin', {})
  assert.equal(started.status, 200)
  assert.equal(started.body.ok, true)
  assert.equal(started.body.started, true)
  assert.equal(started.body.queued, false)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].targetHome, home)

  fs.writeFileSync(path.join(home, 'renew-watchdog.state.json'), JSON.stringify({
    phase: 'renewing', deadlineAt: Date.now() / 1000 + 100, owner: 'proxy',
  }))
  const queued = await call(route, 'POST', '/relogin', {})
  assert.equal(queued.status, 200)
  assert.equal(queued.body.started, true)
  assert.equal(queued.body.queued, true)
  assert.equal(calls.length, 2)

  fs.writeFileSync(path.join(home, 'renew-watchdog.state.json'), JSON.stringify({
    phase: 'renewing', deadlineAt: Date.now() / 1000 + 100, owner: 'manual',
  }))
  const blocked = await call(route, 'POST', '/relogin', {})
  assert.equal(blocked.status, 409)
  assert.match(blocked.body.error, /可見登入/)
  assert.equal(calls.length, 2)
  const wrongMethod = await call(route, 'GET', '/relogin')
  assert.equal(wrongMethod.status, 405)
})

test('GET /status 帶出 Duo 記住此裝置的到期時間（唯讀快取）', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'um-duo-trust-test-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  fs.writeFileSync(path.join(home, 'renew-watchdog.duo-trust.json'), JSON.stringify({
    version: 1, expiresAt: 1797461172.125, readAt: 1797461200.5,
  }))
  const { route } = mount({ logger: { warn() {} } }, {
    ...baseOptions,
    home,
    gatewayStatus: async () => ({ state: 'ready', session: null }),
  })
  const res = await call(route, 'GET', '/status')
  assert.equal(res.body.duoTrust.available, true)
  assert.equal(res.body.duoTrust.expiresAt, 1797461172.125)
  assert.equal(res.body.duoTrust.readAt, 1797461200.5)
})

test('GET /status 帶出可見登入的進度快照（waiting／running／failed）', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'um-visible-login-status-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  fs.writeFileSync(path.join(home, 'renew-watchdog.visible-login.json'), JSON.stringify({
    phase: 'failed', error: 'lock_timeout', requestedAt: 1797461000.25, updatedAt: 1797461030.5,
  }))
  const { route } = mount({ logger: { warn() {} } }, {
    ...baseOptions,
    home,
    gatewayStatus: async () => ({ state: 'login_required', session: null }),
  })
  const res = await call(route, 'GET', '/status')
  assert.equal(res.body.relogin.available, true)
  assert.equal(res.body.relogin.phase, 'failed')
  assert.equal(res.body.relogin.error, 'lock_timeout')
  assert.equal(res.body.relogin.requestedAt, 1797461000.25)
  assert.equal(res.body.relogin.updatedAt, 1797461030.5)
})

test('POST /provider 會建立 provider 並回報模型同步結果', async () => {
  const editor = fakeEditorWithLlm()
  const syncCalls = []
  let proxyInUse = false
  const ctx = { get: (name) => (name === 'configEditor' ? editor : undefined), logger: { warn() {} } }
  const { route } = mount(ctx, {
    ...baseOptions,
    withModelProxy: async operation => {
      proxyInUse = true
      try { return await operation() } finally { proxyInUse = false }
    },
    syncModels: async (cfg, home) => {
      assert.equal(proxyInUse, true)
      syncCalls.push({ cfg, home })
      assert.equal(editor.calls.length, 0)
      return [{ id: 'a', name: 'A' }]
    },
  })

  const res = await call(route, 'POST', '/provider', {})

  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.created, true)
  assert.equal(res.body.models.ok, true)
  assert.equal(syncCalls.length, 1)
  assert.equal(syncCalls[0].home, baseOptions.home)
  assert.equal(editor.calls.length, 1)
  assert.equal(proxyInUse, false)
})

test('POST /provider：模型同步失敗時完全不寫設定', async () => {
  const editor = fakeEditorWithLlm()
  const ctx = { get: (name) => (name === 'configEditor' ? editor : undefined), logger: { warn() {} } }
  const { route } = mount(ctx, {
    ...baseOptions,
    syncModels: async () => {
      throw new Error('proxy is not running')
    },
  })

  const res = await call(route, 'POST', '/provider', {})

  assert.equal(res.status, 500)
  assert.match(res.body.error, /not running/)
  assert.equal(editor.calls.length, 0)
})

test('POST /provider：同步失敗但 provider 本來就有時不回滾', async () => {
  const editor = fakeEditorWithLlm({
    base: { providers: { 'um-genai': { displayName: 'mine', models: [{ id: 'x' }] } } },
  })
  const ctx = { get: (name) => (name === 'configEditor' ? editor : undefined), logger: { warn() {} } }
  const { route } = mount(ctx, {
    ...baseOptions,
    syncModels: async () => {
      throw new Error('proxy is not running')
    },
  })

  const res = await call(route, 'POST', '/provider', {})

  assert.equal(res.status, 500)
  assert.equal(editor.calls.length, 0)
})

test('POST /provider 在沒有 configEditor 時回 503', async () => {
  const { route } = mount({ logger: { warn() {} } }, { ...baseOptions, syncModels: async () => ({ ok: true }) })
  const res = await call(route, 'POST', '/provider', {})
  assert.equal(res.status, 503)
  assert.match(res.body.error, /configEditor/)
})

test('port updates move the local provider and scheduled runtime together', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'um-port-test-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const plugin = fakeEntry()
  const llm = fakeEntry('llm-pi-ai')
  const applied = new Map([
    [plugin, { port: 8788, alwaysOn: true }],
    [llm, { providers: { 'um-genai': { baseURL: 'http://127.0.0.1:8788/v1' } } }],
  ])
  const configEditor = {
    documentPath: path.join(home, 'desktop', 'cordis.patch.yml'),
    entries: () => [plugin, llm],
    edit: async (entry, update) => applied.set(entry, update(applied.get(entry))),
  }
  const { route } = mount({ configEditor }, {
    ...baseOptions, home, portHealth: async () => ({ ok: false, refused: true }),
  })
  const response = await call(route, 'POST', '/settings', { values: { port: 9200, alwaysOn: false } })
  assert.equal(response.status, 200)
  assert.equal(applied.get(llm).providers['um-genai'].baseURL, 'http://127.0.0.1:9200/v1')
  assert.equal(applied.get(plugin).port, 9200)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'um-dsh-runtime.json'), 'utf8')), { port: 9200, alwaysOn: false })
})

test('modelsSyncOutcome：0 與 20 都算成功，20 代表有改寫', () => {
  const synced = modelsSyncOutcome(0, 'in sync: a, b', '')
  assert.equal(synced.ok, true)
  assert.equal(synced.changed, false)

  const applied = modelsSyncOutcome(20, 'applied; restart the DSH host', '')
  assert.equal(applied.ok, true)
  assert.equal(applied.changed, true)
  assert.match(applied.output, /applied/)
})

test('modelsSyncOutcome：10 / 5 / 4 都算失敗，並帶上腳本輸出', () => {
  for (const code of [10, 5, 4]) {
    assert.throws(
      () => modelsSyncOutcome(code, 'drift detected', ''),
      (err) => {
        assert.equal(err.status, 502)
        assert.match(err.message, /drift detected/)
        return true
      },
    )
  }
  // 完全沒有輸出時至少講出結束碼
  assert.throws(
    () => modelsSyncOutcome(4, '', ''),
    (err) => {
      assert.match(err.message, /exit 4/)
      return true
    },
  )
})

// ── 日誌 ──────────────────────────────────────────────────────────────────

test('GET /logs：沒有快照時回 available:false，而不是 500', async () => {
  const { route } = mount({}, baseOptions)
  const res = await call(route, 'GET', '/logs')

  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.available, false)
  assert.match(res.body.file, /log-health\.json$/)
})

test('GET /logs：讀得到看門狗留下的快照', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'um-logs-'))
  const snapshot = {
    checkedAt: 1794570955,
    maxBytes: 8 * 1024 * 1024,
    backups: 3,
    files: [{ name: 'renew-watchdog.log', exists: true, bytes: 2048, backups: 1 }],
    renewal: { failures24h: 0, lastSuccessAt: 1794570000 },
    problems: [],
  }
  fs.writeFileSync(path.join(home, 'log-health.json'), JSON.stringify(snapshot))
  const { route } = mount({}, { ...baseOptions, home })
  const res = await call(route, 'GET', '/logs')

  assert.equal(res.status, 200)
  assert.equal(res.body.available, true)
  assert.equal(res.body.renewal.failures24h, 0)
  assert.equal(res.body.files[0].bytes, 2048)
})

test('GET /logs：快照新鮮時不算過期', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'um-logs-'))
  const now = Math.floor(Date.now() / 1000)
  fs.writeFileSync(
    path.join(home, 'log-health.json'),
    JSON.stringify({ checkedAt: now - 60, staleAfterSeconds: 900, files: [], renewal: {}, problems: [] }),
  )
  const { route } = mount({}, { ...baseOptions, home })
  const res = await call(route, 'GET', '/logs')

  assert.equal(res.body.stale, false)
  assert.ok(res.body.ageSeconds >= 60 && res.body.ageSeconds < 180, `ageSeconds=${res.body.ageSeconds}`)
})

test('GET /logs：看門狗停擺時快照被標成過期', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'um-logs-'))
  const now = Math.floor(Date.now() / 1000)
  fs.writeFileSync(
    path.join(home, 'log-health.json'),
    JSON.stringify({ checkedAt: now - 3600, staleAfterSeconds: 900, files: [], renewal: {}, problems: [] }),
  )
  const { route } = mount({}, { ...baseOptions, home })
  const res = await call(route, 'GET', '/logs')

  assert.equal(res.body.stale, true)
  assert.ok(res.body.ageSeconds >= 3600)
})

test('GET /logs：沒有 checkedAt 的快照一律當成過期', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'um-logs-'))
  fs.writeFileSync(path.join(home, 'log-health.json'), JSON.stringify({ files: [], renewal: {}, problems: [] }))
  const { route } = mount({}, { ...baseOptions, home })
  const res = await call(route, 'GET', '/logs')

  assert.equal(res.body.stale, true)
  assert.equal(res.body.ageSeconds, null)
})

test('GET /logs：壞掉的 JSON 當成沒有快照', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'um-logs-'))
  fs.writeFileSync(path.join(home, 'log-health.json'), '{not json')
  const { route } = mount({}, { ...baseOptions, home })
  const res = await call(route, 'GET', '/logs')

  assert.equal(res.status, 200)
  assert.equal(res.body.available, false)
})

// ── 用量 ──────────────────────────────────────────────────────────────────

test('GET /usage：沒有帳本時回 0，而不是 500', async () => {
  const { route } = mount({}, baseOptions)
  const res = await call(route, 'GET', '/usage')

  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.tokens.totals.requests, 0)
  assert.equal(res.body.tokens.hasUsage, false)
  assert.equal(res.body.requests.available, false)
})

test('GET /usage：token 帳本與 proxy.log 請求數分開回', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'um-usage-api-'))
  const ledger = recordRequest(emptyLedger(Date.now()), { model: 'M', prompt: 10, completion: 5 })
  fs.writeFileSync(path.join(home, 'um-usage.json'), JSON.stringify(ledger))
  fs.writeFileSync(
    path.join(home, 'um-log-usage.json'),
    JSON.stringify({
      checkedAt: 1,
      totals: { requests: 255, chat: 200, failed: 3 },
      byDay: { '2026-12-01': { requests: 3, chat: 2, failed: 0 } },
    }),
  )
  const { route } = mount({}, { ...baseOptions, home })
  const res = await call(route, 'GET', '/usage')

  assert.equal(res.body.tokens.totals.requests, 1)
  assert.equal(res.body.tokens.totals.total, 15)
  assert.equal(res.body.tokens.models[0].model, 'M')
  assert.equal(res.body.requests.available, true)
  assert.equal(res.body.requests.totals.chat, 200)
})

test('GET /usage：記憶體帳本優先，還沒落盤的幾筆也看得到', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'um-usage-api-'))
  const fresh = recordRequest(emptyLedger(Date.now()), { model: 'M2', prompt: 1, completion: 1 })
  const { route } = mount({}, { ...baseOptions, home, usageStore: { ledger: fresh } })
  const res = await call(route, 'GET', '/usage')

  assert.equal(res.body.tokens.models[0].model, 'M2')
  assert.equal(res.body.tokens.totals.total, 2)
})

test('POST /logs/rotate：把清理結果原樣回給設定頁', async () => {
  const calls = []
  const { route } = mount({}, {
    ...baseOptions,
    cleanLogs: async (cfg, home) => {
      calls.push({ cfg, home })
      return { checkedAt: 1, files: [], problems: [] }
    },
  })
  const res = await call(route, 'POST', '/logs/rotate', {})

  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.checkedAt, 1)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].home, baseOptions.home)
})

test('POST /logs/rotate：清理失敗時把狀態碼與原因傳出去', async () => {
  const { route } = mount({}, {
    ...baseOptions,
    cleanLogs: async () => {
      const err = new Error('找不到日誌清理腳本')
      err.status = 500
      throw err
    },
  })
  const res = await call(route, 'POST', '/logs/rotate', {})

  assert.equal(res.status, 500)
  assert.match(res.body.error, /找不到/)
})
