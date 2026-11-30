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
  modelsSyncOutcome,
  parseSettingsPatch,
  providerDefaults,
  readProvider,
  readSettings,
  pythonForCli,
  registerSettingsApi,
  settingDefaults,
  tokenInfo,
} from '../lib/settings-api.js'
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

test('POST /api-key 會寫進 credentials', async () => {
  const credentials = fakeCredentials({ configured: false, writable: true })
  const { route } = mount({ credentials }, baseOptions)
  const res = await call(route, 'POST', '/api-key', { value: '  abc123  ' })

  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.deepEqual(credentials.sets, [['UM_GENAI_API_KEY', 'abc123']])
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
  const result = await ensureProvider(ctx, { port: 9123 })

  assert.equal(result.created, true)
  assert.equal(editor.calls.length, 1)
  assert.equal(editor.calls[0].target, editor.llmEntry)
  const written = editor.calls[0].next
  assert.equal(written.providers['um-genai'].baseURL, 'http://127.0.0.1:9123/v1')
  assert.equal(written.providers['um-genai'].displayName, 'UM GenAI (local proxy)')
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
  await ensureProvider(ctx, { port: 8788 })
  const providers = editor.calls[0].next.providers
  assert.deepEqual(providers.other, { baseURL: 'http://x' })
  assert.ok(providers['um-genai'])
})

test('POST /provider 會建立 provider 並回報模型同步結果', async () => {
  const editor = fakeEditorWithLlm()
  const syncCalls = []
  const ctx = { get: (name) => (name === 'configEditor' ? editor : undefined), logger: { warn() {} } }
  const { route } = mount(ctx, {
    ...baseOptions,
    syncModels: async (cfg, profilePath) => {
      syncCalls.push({ cfg, profilePath })
      return { ok: true, output: 'verified: 7 models match the gateway' }
    },
  })

  const res = await call(route, 'POST', '/provider', {})

  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.created, true)
  assert.equal(res.body.models.ok, true)
  assert.equal(syncCalls.length, 1)
  // 有文件路徑就該傳給腳本，讓它寫回同一個 profile
  assert.equal(syncCalls[0].profilePath, null)
})

test('POST /provider：模型同步失敗時回滾剛建立的 provider', async () => {
  const editor = fakeEditorWithLlm()
  const ctx = { get: (name) => (name === 'configEditor' ? editor : undefined), logger: { warn() {} } }
  const { route } = mount(ctx, {
    ...baseOptions,
    syncModels: async () => {
      throw new Error('proxy is not running')
    },
  })

  const res = await call(route, 'POST', '/provider', {})

  assert.equal(res.status, 200)
  assert.equal(res.body.created, true)
  assert.equal(res.body.models.ok, false)
  assert.match(res.body.models.error, /not running/)
  // 留著空 models 的 provider 會讓 DSH 載入失敗，所以剛建立的必須收回
  assert.equal(res.body.rolledBack, true)
  const last = editor.calls[editor.calls.length - 1].next
  assert.equal(last.providers?.['um-genai'], undefined)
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

  assert.equal(res.body.created, false)
  assert.equal(res.body.rolledBack, false)
  const last = editor.calls[editor.calls.length - 1].next
  assert.equal(last.providers['um-genai'].displayName, 'mine')
})

test('POST /provider 在沒有 configEditor 時回 503', async () => {
  const { route } = mount({ logger: { warn() {} } }, { ...baseOptions, syncModels: async () => ({ ok: true }) })
  const res = await call(route, 'POST', '/provider', {})
  assert.equal(res.status, 503)
  assert.match(res.body.error, /configEditor/)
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
