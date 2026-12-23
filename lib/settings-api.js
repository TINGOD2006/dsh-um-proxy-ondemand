/**
 * dsh-um-proxy-ondemand —— 設定頁的宿主端。
 *
 * 三件事：
 *   1. 狀態快照（代理活著沒、統計、token 剩多少、金鑰設了沒、帳號存了沒）；
 *   2. 一般設定寫入 —— 走 `ctx.configEditor.edit()`，把值原子寫進 profile 的
 *      `cordis.patch.yml` 該列的 config 區塊，再由 Loader 熱重載；
 *   3. 帳密 —— `UM_GENAI_API_KEY` 走 DSH 的 credentials 幕後（`ctx.credentials`），
 *      UM 帳號密碼則原封不動交給外部工具 `um_opencode_setup.py set-credentials`
 *      （它自己用 DPAPI 加密存檔），DSH 這邊不落地、不回讀、不記錄。
 *
 * 與瀏覽器只走同源 HTTP（`/um-proxy-ondemand/api/*`），不碰 RPC：
 * 失敗模式最少，也沒有 connection 服務缺失的降級分支。
 *
 * 設計約束
 * --------
 * - `configEditor` / `credentials` 都可能沒掛載（例如測試用的 mock ctx）。
 *   缺席時回 503 並附說明，插件本體照常運作 —— apply() 不因此拋錯，
 *   所以 lib/index.js 的 inject 維持只有 ['webServer']。
 * - 模型同步沿用宿主的代理生命週期，與一般請求共用喚醒。
 *
 * @module dsh-um-proxy-ondemand/settings-api
 */

import { spawn } from 'node:child_process'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { DEFAULTS, cfgOf, defaults, ensureProxy, healthDetail } from './proxy.js'
import { homeDir } from './paths.js'
import {
  UM_DSH_HEADERS,
  UM_PROVIDER_TIMEOUT_MS,
  UM_STREAM_IDLE_TIMEOUT_MS,
  defaultRetryPolicy,
  effectiveRetryInterval,
  retryPolicyUpgrade,
} from './retry-policy.js'
import { ensureSchedules, readScheduleStatus, removeSchedules } from './schedules.js'
import { collectUsage, readDuoTrust, readLogHealth, readVisibleLogin, tokenInfo } from './status-readers.js'

// 向下相容：既有測試與呼叫端從 settings-api.js 取得這些唯讀讀取器。
export { collectUsage, readDuoTrust, readLogHealth, readVisibleLogin, tokenInfo } from './status-readers.js'

/** 設定頁用的 API 前綴（與唯讀的 /um-proxy-ondemand/state.json 並存，不衝突）。 */
export const API_PREFIX = '/um-proxy-ondemand/api'

/** loader 條目的 id（同時也是 profile patch 的那一列）。 */
const ENTRY_ID = 'dsh-um-proxy-ondemand'

/** DSH provider 用來指向本地代理的憑證引用名稱。 */
const KEY_REF = 'UM_GENAI_API_KEY'
const liveGateway = new Map()

/** 請求內文上限：設定頁送的都是小 JSON，超過就是有人在亂送。 */
const MAX_BODY_BYTES = 64 * 1024

/** 子行程輸出上限：只要錯誤原因的最後一段，不要把整份 log 拉回來。 */
const MAX_OUTPUT_BYTES = 8 * 1024

/** set-credentials 的最長等待。 */
const ACCOUNT_TIMEOUT_MS = 60_000

/** 模型清單同步的最長等待（要連 gateway 抓 /v1/models）。 */
const MODELS_SYNC_TIMEOUT_MS = 120_000

/** 日誌清理的最長等待（只是改名，正常幾十毫秒）。 */
const LOGS_TIMEOUT_MS = 30_000

/**
 * 可以在設定頁編輯的欄位。
 *
 * 只列「改了有意義」的：`idleSeconds` 是測試用的短週期覆寫、`service`
 * 是 /health 的識別字串，兩者都不進 UI（前者會讓 15 分鐘的設定變得難以預期，
 * 後者改了代理就認不出來）。
 */
export const FIELD_SPECS = [
  { key: 'port', kind: 'integer', min: 1, max: 65535, label: '代理埠號', hint: '必須和 provider 的 baseURL 一致（預設 8788）' },
  { key: 'alwaysOn', kind: 'boolean', label: '常駐模式', hint: '開啟後不閒置關閉、宿主啟動時主動喚醒；代理掛掉由看門狗補位' },
  { key: 'manageSchedules', kind: 'boolean', label: '自動管理背景排程', hint: '啟動時確保 Windows 的續期看門狗與模型同步排程存在；不覆蓋非本外掛建立的同名排程' },
  { key: 'idleMinutes', kind: 'integer', min: 0, max: 1440, label: '閒置關閉（分鐘）', hint: '關掉常駐後生效；0 也視為常駐' },
  { key: 'provider', kind: 'string', maxLength: 120, label: 'provider 名稱', hint: '留空＝任何名稱含 um-genai 的 provider' },
  { key: 'startupTimeoutMs', kind: 'integer', min: 1000, max: 2147483647, label: '冷啟動逾時（毫秒）', hint: '等代理 /health 通過的上限（預設 20000）' },
  { key: 'python', kind: 'string', maxLength: 512, label: 'Python 路徑', hint: '啟動代理用的解譯器（預設 pythonw.exe，不閃窗）' },
  { key: 'script', kind: 'string', maxLength: 512, label: '代理腳本', hint: 'um_opencode_setup.py 的完整路徑' },
  { key: 'logFile', kind: 'string', maxLength: 512, label: '代理日誌', hint: '' },
  { key: 'stateFile', kind: 'string', maxLength: 512, label: '狀態檔', hint: '本插件自己的 pid/最後使用時間' },
]

const FIELD_KEYS = FIELD_SPECS.map((spec) => spec.key)

/** 帶 HTTP 狀態碼的錯誤。 */
function httpError(status, message) {
  const err = new Error(message)
  err.status = status
  return err
}

/**
 * 取一個 cordis 服務；沒有就回 undefined（服務缺席是常態，不是錯誤）。
 * @param {object} ctx 宿主上下文。
 * @param {string} name 服務名。
 */
function serviceOf(ctx, name) {
  try {
    if (typeof ctx?.get === 'function') return ctx.get(name) ?? undefined
  } catch {
    /* 沒掛載時 cordis 會拋；這不是錯誤 */
  }
  return ctx?.[name] ?? undefined
}

/** 把 JSON 寫回去；handler 已經送過就不再送第二次。 */
function sendJson(res, status, payload) {
  if (!res || res.writableEnded) return
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(JSON.stringify(payload))
}

/** 讀請求內文（有上限）。 */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    if (!req || typeof req.on !== 'function') {
      resolve({})
      return
    }
    const chunks = []
    let size = 0
    let done = false
    const fail = (err) => {
      if (done) return
      done = true
      reject(err)
    }
    req.on('data', (chunk) => {
      if (done) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        fail(httpError(413, '請求內容過大'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      done = true
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') {
        resolve({})
        return
      }
      try {
        const parsed = JSON.parse(text)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(httpError(400, '請求必須是 JSON 物件'))
          return
        }
        resolve(parsed)
      } catch {
        reject(httpError(400, '請求不是合法 JSON'))
      }
    })
    req.on('error', (err) => fail(httpError(400, String((err && err.message) || err))))
  })
}

/** UM 工具的家目錄（與 scripts/um-renew.py 的規則是同一條）。 */
export function umHome() {
  return path.resolve(homeDir())
}

/**
 * 需要 stdout/exit code 的指令要 python.exe 而不是 pythonw.exe
 * （pythonw 沒有主控台，管線行為不可靠）。
 */
export function pythonForCli(cfg) {
  const python = typeof cfg?.python === 'string' ? cfg.python : ''
  if (python === '') return 'python'
  return python.replace(/pythonw(\.exe)?$/i, (_match, ext) => 'python' + (ext || ''))
}

/** 把密碼從任何要回給瀏覽器/日誌的字串裡抹掉。 */
function redact(text, secret) {
  const value = String(text ?? '')
  if (typeof secret !== 'string' || secret === '') return value
  return value.split(secret).join('***')
}

/** 已知欄位、且值不是 undefined 的部分。 */
function pickKnown(source) {
  const out = {}
  if (!source || typeof source !== 'object') return out
  for (const key of FIELD_KEYS) {
    if (source[key] !== undefined) out[key] = source[key]
  }
  return out
}

/** 預設值（含 index.js 自己處理的兩個鍵）。 */
export function settingDefaults() {
  const base = defaults()
  return {
    port: base.port,
    alwaysOn: false,
    manageSchedules: true,
    idleMinutes: 15,
    provider: '',
    startupTimeoutMs: base.startupTimeoutMs,
    python: base.python,
    script: base.script,
    logFile: base.logFile,
    stateFile: base.stateFile,
  }
}

/**
 * 找出本插件在 loader 裡的那個 Entry。
 * `ctx.fiber.entry` 是首選（就是自己），拿不到才回頭掃 configEditor.entries()。
 */
export function findEntry(ctx, editor) {
  const own = ctx?.fiber?.entry
  if (own && (own.options?.id === ENTRY_ID || own.options?.name === ENTRY_ID)) return own
  if (!editor || typeof editor.entries !== 'function') return null
  let entries = []
  try {
    entries = editor.entries() || []
  } catch {
    return null
  }
  return (
    entries.find((entry) => entry?.options?.id === ENTRY_ID) ??
    entries.find((entry) => entry?.options?.name === ENTRY_ID) ??
    null
  )
}

/**
 * 目前這一列的設定值與「哪些鍵是 profile patch 明確寫的」。
 * 讀不到 configEditor 時至少回有效的 cfg（插件自己手上的那份）。
 */
export function readSettings(ctx, options) {
  const current = { ...settingDefaults(), ...pickKnown(options?.cfg) }
  const result = { current, overridden: [], defaults: settingDefaults(), fields: FIELD_SPECS.map(publicField) }
  const editor = serviceOf(ctx, 'configEditor')
  if (!editor || typeof editor.configuration !== 'function') return result
  let rows = []
  try {
    rows = editor.configuration() || []
  } catch {
    return result
  }
  const entry = findEntry(ctx, editor)
  const row =
    rows.find((item) => item?.entry === entry) ??
    rows.find((item) => item?.entry?.options?.id === ENTRY_ID) ??
    rows.find((item) => item?.entry?.options?.name === ENTRY_ID)
  if (!row) return result
  const inherited = pickKnown(row.inherited)
  const override = pickKnown(row.override)
  result.current = { ...settingDefaults(), ...inherited, ...override }
  result.overridden = Object.keys(override)
  return result
}

/** 給瀏覽器的欄位描述（不含伺服器端的驗證實作）。 */
function publicField(spec) {
  const out = { key: spec.key, kind: spec.kind, label: spec.label, hint: spec.hint }
  if (spec.min !== undefined) out.min = spec.min
  if (spec.max !== undefined) out.max = spec.max
  if (spec.maxLength !== undefined) out.maxLength = spec.maxLength
  return out
}

/** 單一欄位的型別轉換與驗證。 */
function coerceField(spec, raw) {
  if (spec.kind === 'boolean') {
    if (typeof raw === 'boolean') return raw
    if (raw === 'true' || raw === 1 || raw === '1') return true
    if (raw === 'false' || raw === 0 || raw === '0') return false
    throw httpError(400, `${spec.key} 只能是 true 或 false`)
  }
  if (spec.kind === 'integer') {
    const value = typeof raw === 'number' ? raw : Number(String(raw).trim())
    if (!Number.isFinite(value) || !Number.isInteger(value)) {
      throw httpError(400, `${spec.key} 必須是整數`)
    }
    if (value < spec.min || value > spec.max) {
      throw httpError(400, `${spec.key} 必須介於 ${spec.min} 與 ${spec.max} 之間`)
    }
    return value
  }
  const value = String(raw).trim()
  if (value.length > spec.maxLength) throw httpError(400, `${spec.key} 太長（上限 ${spec.maxLength}）`)
  if (/[\r\n]/.test(value)) throw httpError(400, `${spec.key} 不能包含換行`)
  return value
}

/**
 * 把瀏覽器送來的 `{ values: {...} }` 變成 configEditor 要的 patch。
 * 空字串／null 代表「拿掉這個覆寫、回到預設」，所以值會是 undefined。
 */
export function parseSettingsPatch(body) {
  const values = body && typeof body.values === 'object' && body.values !== null ? body.values : body
  if (!values || typeof values !== 'object' || Array.isArray(values)) {
    throw httpError(400, '需要 { values: { ... } }')
  }
  const unknown = Object.keys(values).filter((key) => !FIELD_KEYS.includes(key))
  if (unknown.length > 0) throw httpError(400, `不認得的設定欄位：${unknown.join(', ')}`)
  const patch = {}
  for (const spec of FIELD_SPECS) {
    if (!Object.prototype.hasOwnProperty.call(values, spec.key)) continue
    const raw = values[spec.key]
    const blank = raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '')
    if (blank) {
      if (spec.kind === 'boolean') throw httpError(400, `${spec.key} 只能是 true 或 false`)
      patch[spec.key] = undefined
      continue
    }
    patch[spec.key] = coerceField(spec, raw)
  }
  if (Object.keys(patch).length === 0) throw httpError(400, '沒有要儲存的欄位')
  return patch
}

/** 寫回 profile 的 cordis.patch.yml（再由 Loader 熱重載）。 */
export async function saveSettings(ctx, patch, options = {}) {
  const editor = serviceOf(ctx, 'configEditor')
  if (!editor || typeof editor.edit !== 'function') {
    throw httpError(503, '宿主沒有提供 configEditor 服務，無法儲存設定')
  }
  const entry = findEntry(ctx, editor)
  if (!entry) throw httpError(503, `找不到插件條目 ${ENTRY_ID}，無法儲存設定`)
  const current = cfgOf(options.cfg)
  const next = { ...current, ...patch, port: 'port' in patch ? patch.port ?? DEFAULTS.port : current.port }
  if (next.port !== current.port) {
    const health = await (options.portHealth ?? healthDetail)(next.port, 600)
    if (!health.ok && !health.refused) throw httpError(409, `埠 ${next.port} 上的服務無法辨識為 UM 代理`)
  }
  const change = (value) => {
    const result = { ...(value || {}) }
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete result[key]
      else result[key] = value
    }
    return result
  }
  const llmEntry = next.port !== current.port ? findLlmEntry(ctx) : null
  let moved = false
  const replaceUrl = (value, before, after, requireMatch) => {
    const provider = value?.providers?.[PROVIDER_ID]
    if (!provider) return value
    if (provider.baseURL !== providerDefaults(before).baseURL) {
      if (requireMatch) throw httpError(409, 'provider 使用自訂 baseURL，請先讓它指向目前的本機代理埠')
      return value
    }
    moved = true
    return { ...value, providers: { ...value.providers, [PROVIDER_ID]: {
      ...provider, baseURL: providerDefaults(after).baseURL,
    } } }
  }
  if (llmEntry) await editor.edit(llmEntry, value => replaceUrl(value, current, next, true))
  try {
    await editor.edit(entry, change)
  } catch (error) {
    if (moved) await editor.edit(llmEntry, value => replaceUrl(value, next, current, false))
    throw error
  }
  persistDesktopRuntime(ctx, next, options.home)
}

/** DSH 內建的 llm provider 外掛；um-genai 這個 provider 必須掛在它底下。 */
export const LLM_ENTRY_NAME = '@deepseek-ai/dsh-llm-pi-ai'

/** 本外掛服務的 provider 名稱。 */
export const PROVIDER_ID = 'um-genai'

/** configEditor.documentPath 可能是字串或 getter。 */
function documentPathOf(editor) {
  if (!editor) return null
  let value
  try {
    value = typeof editor.documentPath === 'function' ? editor.documentPath() : editor.documentPath
  } catch {
    return null
  }
  return typeof value === 'string' && value !== '' ? value : null
}

export function persistDesktopRuntime(ctx, cfg, home = umHome()) {
  const profile = documentPathOf(serviceOf(ctx, 'configEditor'))
  if (!profile || path.basename(path.dirname(profile)) !== 'desktop') return
  const file = path.join(home, 'um-dsh-runtime.json')
  const temp = `${file}.${randomUUID()}.tmp`
  const alwaysOn = (cfg.alwaysOn ?? true) === true || Number(cfg.idleMinutes) === 0
  const value = JSON.stringify({ port: cfg.port, alwaysOn })
  try {
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === value) return
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(temp, value, 'utf8')
    fs.renameSync(temp, file)
  } catch (error) {
    ctx.logger?.warn?.(`UM 排程設定同步失敗：${error.message}`)
  } finally {
    try { fs.rmSync(temp, { force: true }) } catch { /* best effort */ }
  }
}

/**
 * 找出 llm-pi-ai 的 loader 條目。
 * 它來自 DSH 內建的 bundle，所以即使 profile patch 沒寫過也找得到。
 */
export function findLlmEntry(ctx) {
  const editor = serviceOf(ctx, 'configEditor')
  if (!editor || typeof editor.entries !== 'function') return null
  let entries = []
  try {
    entries = editor.entries() || []
  } catch {
    return null
  }
  return (
    entries.find((entry) => entry?.options?.name === LLM_ENTRY_NAME) ??
    entries.find((entry) => entry?.options?.id === 'llm-pi-ai') ??
    null
  )
}

/** 建立 provider 時寫入的預設值；baseURL 跟著代理埠號走。 */
export function providerDefaults(cfg) {
  const port = Number.isInteger(cfg?.port) ? cfg.port : DEFAULTS.port
  return {
    displayName: 'UM GenAI (local proxy)',
    apiKeyEnv: KEY_REF,
    api: 'openai-completions',
    baseURL: `http://127.0.0.1:${port}/v1`,
    headers: { ...UM_DSH_HEADERS },
    retryPolicy: defaultRetryPolicy(),
    // DSH 預設 5 分鐘沒有收到任何 chunk 就中斷；長推理任務需要更長的靜默容忍。
    streamIdleTimeoutMs: UM_STREAM_IDLE_TIMEOUT_MS,
    // OpenAI SDK 預設 10 分鐘的請求逾時也要放寬，否則長推理會先被 SDK 砍掉。
    timeoutMs: UM_PROVIDER_TIMEOUT_MS,
    models: [],
  }
}

/**
 * 合併 provider 的預設值，並只升級本外掛以前寫入的舊設定。
 *
 * - 指向本機預設代理：確保 X-UM-Retry-Owner、舊版 retryPolicy 與缺少的
 *   streamIdleTimeoutMs 升級；使用者自訂的 headers/retryPolicy/逾時保留。
 * - 使用者把 baseURL 指到別處：不注入任何本地代理專屬欄位。
 */
export function mergeProviderDefaults(previous, defaults = providerDefaults()) {
  const existing = previous && typeof previous === 'object' && !Array.isArray(previous)
    ? previous
    : {}
  const merged = { ...defaults, ...existing }
  if (merged.baseURL === defaults.baseURL) {
    const headers = existing.headers && typeof existing.headers === 'object' && !Array.isArray(existing.headers)
      ? existing.headers
      : {}
    merged.headers = { ...defaults.headers, ...headers }
    // 這是避免 DSH 與代理雙重重試的協議標記，本機 provider 必須帶上。
    merged.headers['X-UM-Retry-Owner'] = defaults.headers['X-UM-Retry-Owner']
    const upgraded = retryPolicyUpgrade(existing.retryPolicy)
    if (upgraded !== undefined) merged.retryPolicy = upgraded
    if (existing.streamIdleTimeoutMs === undefined || existing.streamIdleTimeoutMs === null) {
      merged.streamIdleTimeoutMs = defaults.streamIdleTimeoutMs
    }
    if (existing.timeoutMs === undefined || existing.timeoutMs === null) {
      merged.timeoutMs = defaults.timeoutMs
    }
  } else {
    if (existing.headers === undefined) delete merged.headers
    if (existing.retryPolicy === undefined) delete merged.retryPolicy
    if (existing.streamIdleTimeoutMs === undefined) delete merged.streamIdleTimeoutMs
    if (existing.timeoutMs === undefined) delete merged.timeoutMs
  }
  return merged
}

/**
 * 目前 profile patch 裡的 um-genai provider 狀態（給設定頁顯示）。
 * 「有沒有設定」看的是 override 層，因為 provider 只能由使用者（或這個按鈕）寫進去。
 */
export function readProvider(ctx) {
  const result = { entry: false, configured: false, models: 0, baseURL: null }
  const editor = serviceOf(ctx, 'configEditor')
  if (!editor || typeof editor.configuration !== 'function') return result
  const entry = findLlmEntry(ctx)
  result.entry = Boolean(entry)
  if (!entry) return result
  let rows = []
  try {
    rows = editor.configuration() || []
  } catch {
    return result
  }
  const row = rows.find((item) => item?.entry === entry)
  // 只看 override 層：provider 只能由使用者（或這顆按鈕）寫進 profile patch，
  // 內建 bundle 不會提供 um-genai，所以 inherited 有值也不算「已建立」。
  const config = { ...(row?.override || {}) }
  const provider = config?.providers?.[PROVIDER_ID]
  if (provider && typeof provider === 'object' && !Array.isArray(provider)) {
    result.configured = true
    result.models = Array.isArray(provider.models) ? provider.models.length : 0
    const models = Array.isArray(provider.models) ? provider.models.filter(model => model?.id) : []
    result.modelIds = models.map(model => model.id)
    result.modelInputs = Object.fromEntries(models.map(model => [model.id, model.input]))
    result.baseURL = typeof provider.baseURL === 'string' ? provider.baseURL : null
    const policy = provider.retryPolicy
    const intervalMs = effectiveRetryInterval(policy)
    result.retry = {
      intervalMs,
      maxRetries: Number.isInteger(policy?.maxRetries) ? policy.maxRetries : null,
      windowMs: intervalMs !== null && Number.isInteger(policy?.maxRetries)
        ? intervalMs * policy.maxRetries
        : null,
      codes: Array.isArray(policy?.retryableCodes) ? policy.retryableCodes.slice(0, 16) : [],
      upgradeRequired: retryPolicyUpgrade(policy) !== undefined &&
        !isDeepStrictEqual(policy, retryPolicyUpgrade(policy)),
    }
    result.streamIdleTimeoutMs = Number.isFinite(provider.streamIdleTimeoutMs)
      ? provider.streamIdleTimeoutMs
      : null
    result.timeoutMs = Number.isFinite(provider.timeoutMs)
      ? provider.timeoutMs
      : null
  }
  return result
}

/**
 * 把 um-genai provider 寫進 profile patch。
 * 已經有就只補缺的鍵，不覆寫使用者自己調過的值。
 */
export async function ensureProvider(ctx, cfg, models) {
  const editor = serviceOf(ctx, 'configEditor')
  if (!editor || typeof editor.edit !== 'function') {
    throw httpError(503, '宿主沒有提供 configEditor 服務，無法建立 provider')
  }
  const entry = findLlmEntry(ctx)
  if (!entry) {
    throw httpError(
      503,
      `找不到 ${LLM_ENTRY_NAME} 條目（DSH 內建的 llm provider 外掛），無法建立 ${PROVIDER_ID} provider`,
    )
  }
  let created = false
  await editor.edit(entry, (current) => {
    const next = { ...(current || {}) }
    const providers = { ...(next.providers || {}) }
    const existing = providers[PROVIDER_ID]
    created = !(existing && typeof existing === 'object' && !Array.isArray(existing))
    const previous = created ? {} : existing
    const defaults = providerDefaults(cfg)
    const previousModels = Array.isArray(previous.models) ? previous.models : []
    const known = new Map(previousModels.map(model => [model?.id, model]))
    const catalog = Array.isArray(models) ? models.map(model => ({ ...known.get(model.id), ...model })) : previousModels
    if (catalog.length === 0) throw httpError(502, 'UM 閘道沒有可用的模型，未寫入 provider')
    const merged = { ...mergeProviderDefaults(previous, defaults), models: catalog }
    providers[PROVIDER_ID] = merged
    next.providers = providers
    return next
  })
  return { created }
}

/**
 * 啟動時把舊版外掛寫入的 provider 設定升級到新政策（不碰自訂值）。
 * 只有 um-genai 已存在且指向本機代理時才會動手；失敗交給呼叫端記警告。
 */
export async function upgradeProviderSettings(ctx, cfg) {
  const editor = serviceOf(ctx, 'configEditor')
  if (!editor || typeof editor.edit !== 'function' || typeof editor.configuration !== 'function') {
    return { updated: false, reason: 'unavailable' }
  }
  const entry = findLlmEntry(ctx)
  if (!entry) return { updated: false, reason: 'no-entry' }
  let rows = []
  try { rows = editor.configuration() || [] } catch { return { updated: false, reason: 'unreadable' } }
  const row = rows.find((item) => item?.entry === entry)
  const existing = row?.override?.providers?.[PROVIDER_ID]
  if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
    return { updated: false, reason: 'not-configured' }
  }
  const defaults = providerDefaults(cfg)
  if (existing.baseURL && existing.baseURL !== defaults.baseURL) {
    return { updated: false, reason: 'custom-baseURL' }
  }
  const upgraded = mergeProviderDefaults(existing, defaults)
  if (isDeepStrictEqual(upgraded, existing)) return { updated: false, reason: 'current' }
  let updated = false
  await editor.edit(entry, (current) => {
    const providers = { ...(current?.providers || {}) }
    // 若設定在我們讀取後被其他人改過，不要蓋掉；下一次啟動會重新判斷。
    if (!isDeepStrictEqual(providers[PROVIDER_ID], existing)) return current
    providers[PROVIDER_ID] = upgraded
    updated = true
    return { ...current, providers }
  })
  return { updated, reason: updated ? 'upgraded' : 'changed-concurrently' }
}

/** 外掛自帶的模型清單同步腳本。 */
export function modelsSyncScript() {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'um-models-sync.py')
}

/**
 * 把 `um-models-sync.py` 的結束碼翻成結果。
 * 它的結束碼不是單純的 0/1：0 = 本來就同步，20 = 有改寫並已套用，
 * 10 = 有落差但沒給 --apply，5 = 驗證失敗，4 = 環境錯誤。
 */
export function modelsSyncOutcome(code, out, err) {
  if (code === 0 || code === 20) {
    return { ok: true, changed: code === 20, output: String(out || '').trim() }
  }
  throw httpError(502, String(err || out || '').trim() || `模型同步失敗（exit ${code}）`)
}

/**
 * 取得已驗證的模型清單，設定的寫入由宿主 configEditor 負責。
 */
export function runModelsSync(cfg, home, timeoutMs = MODELS_SYNC_TIMEOUT_MS) {
  const script = modelsSyncScript()
  if (!fs.existsSync(script)) {
    return Promise.reject(httpError(500, `找不到模型同步腳本：${script}`))
  }
  const python = pythonForCli(cfg)
  const port = Number.isInteger(cfg?.port) ? cfg.port : DEFAULTS.port
  const args = ['-B', script, '--catalog-json', '--base-url', `http://127.0.0.1:${port}/v1`, '--api-key-file', path.join(home, 'local-api-key')]
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(python, args, { windowsHide: true })
    } catch (err) {
      reject(httpError(500, `無法啟動 ${python}：${String((err && err.message) || err)}`))
      return
    }
    let out = ''
    let err = ''
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* 已經結束 */
      }
      reject(httpError(504, `模型同步逾時（${Math.round(timeoutMs / 1000)} 秒）`))
    }, timeoutMs)
    child.stdout?.on('data', (chunk) => {
      if (out.length < 128 * 1024) out += chunk
    })
    child.stderr?.on('data', (chunk) => {
      if (err.length < MAX_OUTPUT_BYTES) err += chunk
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(httpError(500, `無法啟動 ${python}：${String((error && error.message) || error)}`))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      try {
        const result = modelsSyncOutcome(code, out, err)
        const models = JSON.parse(result.output)
        if (!Array.isArray(models) || !models.length ||
            models.some(model => typeof model?.id !== 'string' || !model.id || typeof model.name !== 'string') ||
            new Set(models.map(model => model.id)).size !== models.length) {
          throw httpError(502, 'UM 閘道回傳無效的模型清單')
        }
        resolve(models)
      } catch (error) {
        reject(error)
      }
    })
  })
}

/** 日誌清理腳本（與 um-models-sync.py 同一個目錄）。 */
export function logsScript() {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'um_logs.py')
}

/**
 * 跑 `um_logs.py --clean`：輪替 + 重寫 log-health.json。
 *
 * 平常由看門狗每 5 分鐘做一次；這支只給設定頁的「立即清理」按鈕用。
 */
export function runLogClean(cfg, home, timeoutMs = LOGS_TIMEOUT_MS) {
  const script = logsScript()
  if (!fs.existsSync(script)) {
    return Promise.reject(httpError(500, `找不到日誌清理腳本：${script}`))
  }
  const python = pythonForCli(cfg)
  const args = ['-B', script, '--clean', '--json']
  if (home) args.push('--proxy-log', path.join(home, 'proxy.log'))
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(python, args, { windowsHide: true })
    } catch (err) {
      reject(httpError(500, `無法啟動 ${python}：${String((err && err.message) || err)}`))
      return
    }
    let out = ''
    let err = ''
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* 已經結束 */
      }
      reject(httpError(504, `日誌清理逾時（${Math.round(timeoutMs / 1000)} 秒）`))
    }, timeoutMs)
    child.stdout?.on('data', (chunk) => {
      if (out.length < MAX_OUTPUT_BYTES * 8) out += chunk
    })
    child.stderr?.on('data', (chunk) => {
      if (err.length < MAX_OUTPUT_BYTES) err += chunk
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(httpError(500, `無法啟動 ${python}：${String((error && error.message) || error)}`))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) {
        reject(httpError(502, String(err || out || '').trim() || `日誌清理失敗（exit ${code}）`))
        return
      }
      try {
        resolve(JSON.parse(out))
      } catch {
        reject(httpError(502, '日誌清理腳本沒有回傳 JSON'))
      }
    })
  })
}

/**
 * 呼叫外部工具的 `set-credentials --stdin`：`username<TAB>password` 從 stdin 進去。
 * 密碼全程不進 argv（不會出現在任何 process 清單或日誌裡）。
 */
export function saveAccountCredentials(cfg, credentials, timeoutMs = ACCOUNT_TIMEOUT_MS) {
  // 先驗請求本身（使用者能改的），再驗環境（使用者可能要先去裝東西）。
  // 順序反過來的話，一台還沒裝代理腳本的機器上「密碼沒填」會回 500，
  // 使用者就看不到真正該修的那個欄位。
  const username = String(credentials?.username ?? '')
  const password = String(credentials?.password ?? '')
  if (username.trim() === '') return Promise.reject(httpError(400, '帳號不能是空的'))
  if (password === '') return Promise.reject(httpError(400, '密碼不能是空的'))
  if (/[\t\r\n]/.test(username)) return Promise.reject(httpError(400, '帳號不能包含定位或換行字元'))
  if (/[\r\n]/.test(password)) return Promise.reject(httpError(400, '密碼不能包含換行字元'))

  const script = typeof cfg?.script === 'string' ? cfg.script : ''
  if (script === '') return Promise.reject(httpError(500, '沒有設定代理腳本路徑'))
  if (!fs.existsSync(script)) return Promise.reject(httpError(500, `找不到腳本：${script}`))

  const python = pythonForCli(cfg)
  return new Promise((resolve, reject) => {
    let settled = false
    let timer = null
    const finish = (fn, arg) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      fn(arg)
    }
    let child
    try {
      child = spawn(python, ['-B', script, 'set-credentials', '--stdin'], {
        cwd: path.dirname(script),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (err) {
      finish(reject, httpError(500, `無法啟動 ${python}：${(err && err.message) || err}`))
      return
    }
    let stdout = ''
    let stderr = ''
    timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* 已經結束就沒差 */
      }
      finish(reject, httpError(504, '設定帳密逾時'))
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()

    child.stdout?.on('data', (chunk) => {
      if (stdout.length < MAX_OUTPUT_BYTES) stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < MAX_OUTPUT_BYTES) stderr += chunk.toString('utf8')
    })
    child.on('error', (err) => {
      finish(reject, httpError(500, `無法執行 ${python}：${(err && err.message) || err}`))
    })
    child.on('close', (code) => {
      if (code === 0) {
        finish(resolve, { ok: true })
        return
      }
      const detail = redact(stderr || stdout, password).trim().slice(-400)
      finish(reject, httpError(500, `set-credentials 失敗（exit ${code}）${detail ? '：' + detail : ''}`))
    })
    // 子行程提早關掉 stdin 不該讓整個請求炸掉
    child.stdin?.on('error', () => {})
    child.stdin?.end(`${username}\t${password}\n`, 'utf8')
  })
}

/** 換掉 `UM_GENAI_API_KEY`（空值一律拒絕：要清掉請走 unset，這裡不做）。 */
export async function saveApiKey(ctx, value, { home = umHome(), useLocalKey = false } = {}) {
  const credentials = serviceOf(ctx, 'credentials')
  if (!credentials || typeof credentials.set !== 'function') {
    throw httpError(503, '宿主沒有提供 credentials 服務，無法儲存金鑰')
  }
  const key = typeof value === 'string' ? value.trim() : ''
  if (key === '' && !useLocalKey) throw httpError(400, '金鑰不能是空的')
  if (key.length > 4096) throw httpError(400, '金鑰太長')
  if (typeof credentials.describe === 'function') {
    const info = await credentials.describe(KEY_REF)
    if (info && info.writable === false) {
      throw httpError(409, `${KEY_REF} 由啟動環境的環境變數提供，在這裡寫不進去；請先清掉那個變數`)
    }
  }
  let local
  try { local = fs.readFileSync(path.join(home, 'local-api-key'), 'utf8').trim() } catch {
    throw httpError(503, '找不到本機代理金鑰，請先完成 UM 代理設定')
  }
  if (!local) throw httpError(503, '本機代理金鑰為空')
  const supplied = Buffer.from(key)
  const expected = Buffer.from(local)
  if (!useLocalKey && (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))) {
    throw httpError(409, '金鑰與本機代理不一致，請使用本機代理金鑰')
  }
  await credentials.set(KEY_REF, local)
  return { ok: true, ref: KEY_REF }
}

function modelSyncStatus(home) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(home, 'um-models-sync.status.json'), 'utf8'))
    return { state: data.state, reason: data.reason, checkedAt: data.checkedAt }
  } catch {
    return null
  }
}

async function detectLoadedModels(ctx, provider) {
  const llm = serviceOf(ctx, 'llm')
  if (!provider.configured || typeof llm?.listModels !== 'function') return
  try {
    const models = await llm.listModels(PROVIDER_ID)
    const loaded = new Map(models.map(model => [model.id, model.inputModalities]))
    provider.reloadRequired = loaded.size !== provider.modelIds.length ||
      provider.modelIds.some(id => !loaded.has(id) ||
        (Array.isArray(provider.modelInputs[id]) && Array.isArray(loaded.get(id)) &&
          String([...provider.modelInputs[id]].sort()) !== String([...loaded.get(id)].sort())))
  } catch {
    provider.reloadRequired = true
  }
}

async function gatewayStatus(home, port, running) {
  if (!running || !Number.isInteger(port)) return { state: 'asleep', session: null }
  let key
  try { key = fs.readFileSync(path.join(home, 'local-api-key'), 'utf8').trim() } catch { return { state: 'unknown', session: null } }
  if (!key) return { state: 'unknown', session: null }
  const identity = `${home}\n${port}`
  const cached = liveGateway.get(identity) ?? {}
  liveGateway.set(identity, cached)
  const get = async (suffix, timeout) => {
    const response = await fetch(`http://127.0.0.1:${port}/diagnostics${suffix}`, {
      headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(timeout), redirect: 'error',
    })
    if (!response.ok) throw new Error(String(response.status))
    return response.json()
  }
  let light
  try { light = await get('', 750) } catch { return { state: 'unknown', verifiedAt: cached.verifiedAt, session: cached.session ?? null } }
  cached.session = light.session ?? null
  if (light.session?.renewing) return { state: 'renewing', verifiedAt: cached.verifiedAt, session: light.session }
  if (!cached.pending && (!cached.verifiedAt || Date.now() - cached.verifiedAt > 60_000)) {
    cached.pending = get('?probe=1', 5000).then(data => {
      cached.state = data.upstream?.ok ? 'ready' : [401, 403].includes(data.upstream?.status) ? 'rejected' : 'unreachable'
    }, () => { cached.state = 'unreachable' }).finally(() => {
      cached.verifiedAt = Date.now()
      cached.pending = null
    })
  }
  const loginRequired = (light.session?.loginRequired ?? light.session?.loginPrompted) === true
  return {
    state: loginRequired ? 'login_required' : cached.state ?? 'checking',
    verifiedAt: cached.verifiedAt,
    session: light.session ?? null,
  }
}

/**
 * 啟動可見登入視窗：與背景 campaign 共用同一把 OS 鎖，先關閉隱藏瀏覽器，
 * 再由 scripts/um-visible-login.py 執行 `login --window`。 detached 啟動，
 * 設定頁立即回 200 後輪詢 /status。
 */
export function startVisibleLogin(cfg, home = umHome()) {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'um-visible-login.py')
  if (!fs.existsSync(script)) throw httpError(500, `找不到可見登入腳本：${script}`)
  if (!fs.existsSync(home)) throw httpError(503, `UM 家目錄不存在：${home}`)
  const python = pythonForCli(cfg)
  let child
  try {
    child = spawn(python, ['-B', script, '170'], {
      cwd: home, detached: true, windowsHide: true, stdio: 'ignore',
      env: { ...process.env, UM_OPENCODE_HOME: home },
    })
  } catch (err) {
    throw httpError(500, `無法啟動可見登入：${String((err && err.message) || err)}`)
  }
  child.on('error', () => { /* surfaced by the next status poll / log */ })
  child.unref()
  return { started: true, timeoutSeconds: 170, log: path.join(home, 'visible-login.log') }
}

/** 蒐集狀態頁要的全部資料。 */
export async function collectStatus(ctx, options) {
  const cfg = options?.cfg || {}
  const home = options?.home || umHome()
  const status = typeof options?.snapshot === 'function' ? await options.snapshot() : {}

  const credentials = serviceOf(ctx, 'credentials')
  let key = { available: Boolean(credentials), configured: false, writable: false }
  if (credentials && typeof credentials.describe === 'function') {
    try {
      const info = await credentials.describe(KEY_REF)
      key = {
        available: true,
        ref: KEY_REF,
        configured: Boolean(info?.configured),
        writable: Boolean(info?.writable),
        source: info?.source ?? null,
      }
    } catch (err) {
      key = { available: true, ref: KEY_REF, configured: false, writable: false, error: String((err && err.message) || err) }
    }
  }

  const accountFile = path.join(home, 'credentials.dat')
  let accountConfigured = false
  try {
    accountConfigured = fs.statSync(accountFile).isFile()
  } catch {
    accountConfigured = false
  }

  // 代理腳本不在外掛裡（它是 UM 校內工具），所以「找不到」是第一次安裝最常見的失敗。
  // 把解析後的路徑與存在與否一起回給設定頁，讓狀態區能直接說清楚要補什麼。
  const resolved = cfgOf(cfg)
  let scriptExists = false
  try {
    scriptExists = fs.statSync(resolved.script).isFile()
  } catch {
    scriptExists = false
  }

  let settings
  try {
    settings = readSettings(ctx, options)
  } catch (err) {
    settings = {
      current: { ...settingDefaults(), ...pickKnown(cfg) },
      overridden: [],
      defaults: settingDefaults(),
      fields: FIELD_SPECS.map(publicField),
      error: String((err && err.message) || err),
    }
  }

  const provider = readProvider(ctx)
  provider.portMismatch = provider.configured && provider.baseURL !== providerDefaults(resolved).baseURL
  if (provider.portMismatch && provider.retry) provider.retry.upgradeRequired = false
  provider.sync = modelSyncStatus(home)
  const [, gateway] = await Promise.all([
    detectLoadedModels(ctx, provider),
    (options?.gatewayStatus ?? gatewayStatus)(home, resolved.port, status.running),
  ])
  let schedules = null
  try {
    schedules = options?.readSchedules ? options.readSchedules(home) : readScheduleStatus(home)
  } catch {
    schedules = null
  }
  return {
    ok: true,
    widget: ENTRY_ID,
    host: { api: API_PREFIX, home, script: { path: resolved.script, exists: scriptExists } },
    status,
    key,
    account: { configured: accountConfigured, path: accountFile },
    token: tokenInfo(path.join(home, 'upstream-token')),
    provider,
    gateway,
    duoTrust: readDuoTrust(home),
    relogin: readVisibleLogin(home),
    schedules,
    settings,
  }
}

/** 路由表：method + path → 處理函式。 */
async function dispatch(ctx, options, route, method, req, res) {
  if (route === '/status' && method === 'GET') {
    sendJson(res, 200, await collectStatus(ctx, options))
    return
  }
  if (route === '/settings' && method === 'GET') {
    sendJson(res, 200, { ok: true, ...readSettings(ctx, options) })
    return
  }
  if (route === '/settings' && method === 'POST') {
    const patch = parseSettingsPatch(await readJsonBody(req))
    await saveSettings(ctx, patch, options)
    sendJson(res, 200, { ok: true, restarting: true, saved: Object.keys(patch) })
    return
  }
  if (route === '/account' && method === 'POST') {
    const body = await readJsonBody(req)
    const result = await saveAccountCredentials(options?.cfg || {}, {
      username: body.username,
      password: body.password,
    })
    sendJson(res, 200, { ok: result.ok, ref: 'credentials.dat' })
    return
  }
  if (route === '/api-key' && method === 'POST') {
    const body = await readJsonBody(req)
    sendJson(res, 200, await saveApiKey(ctx, body.value, { home: options?.home, useLocalKey: body.useLocalKey === true }))
    return
  }
  if (route === '/provider' && method === 'POST') {
    const cfg = options?.cfg || {}
    const editor = serviceOf(ctx, 'configEditor')
    if (typeof editor?.edit !== 'function' || !findLlmEntry(ctx)) throw httpError(503, 'configEditor 無法寫入 UM provider')
    const home = options?.home || umHome()
    const sync = options?.syncModels ?? runModelsSync
    const discover = () => sync(cfg, home)
    let models
    if (options?.withModelProxy) models = await options.withModelProxy(discover)
    else {
      if (!options?.syncModels) await ensureProxy(cfg)
      models = await discover()
    }
    if (!Array.isArray(models) || !models.length) throw httpError(502, 'UM 閘道沒有可用模型')
    const ensured = await ensureProvider(ctx, cfg, models)
    sendJson(res, 200, {
      ok: true,
      created: ensured.created,
      provider: readProvider(ctx),
      models: { ok: true, count: models.length },
    })
    return
  }
  if (route === '/logs' && method === 'GET') {
    const home = options?.home || umHome()
    sendJson(res, 200, { ok: true, ...readLogHealth(home) })
    return
  }
  if (route === '/usage' && method === 'GET') {
    const home = options?.home || umHome()
    sendJson(res, 200, { ok: true, ...collectUsage(home, { usageStore: options?.usageStore }) })
    return
  }
  if (route === '/logs/rotate' && method === 'POST') {
    const home = options?.home || umHome()
    const clean = typeof options?.cleanLogs === 'function' ? options.cleanLogs : runLogClean
    sendJson(res, 200, { ok: true, ...(await clean(options?.cfg || {}, home)) })
    return
  }
  if ((route === '/schedules/ensure' || route === '/schedules/remove') && method === 'POST') {
    const home = options?.home || umHome()
    const remove = route === '/schedules/remove'
    const injected = remove ? options?.removeSchedules : options?.ensureSchedules
    const operation = typeof injected === 'function' ? injected : (remove ? removeSchedules : ensureSchedules)
    // Body is deliberately ignored: task names/commands are fixed plugin code.
    await readJsonBody(req)
    const result = await operation({ home, python: options?.cfg?.python })
    sendJson(res, 200, { ok: result?.ok === true, schedules: result })
    return
  }
  if (route === '/relogin' && method === 'POST') {
    const home = options?.home || umHome()
    await readJsonBody(req)
    let state = null
    try { state = JSON.parse(fs.readFileSync(path.join(home, 'renew-watchdog.state.json'), 'utf8')) } catch { state = null }
    const active = Boolean(state && state.phase === 'renewing' && Number(state.deadlineAt) > Date.now() / 1000)
    if (active && state.owner === 'manual') {
      throw httpError(409, '可見登入正在進行中，請在彈出的 Chrome 完成登入。')
    }
    const starter = options?.startVisibleLogin ?? startVisibleLogin
    const result = await starter(options?.cfg || {}, home)
    // queued：背景 campaign 正持有鎖。可見登入 helper 會寫 takeover 檔請它
    // 讓出，再接手那把鎖；設定頁據此示「已排隊接管」。
    sendJson(res, 200, { ok: result?.started !== false, ...(result || {}), queued: active })
    return
  }
  const known = ['/status', '/settings', '/account', '/api-key', '/provider', '/logs', '/logs/rotate', '/usage',
    '/schedules/ensure', '/schedules/remove', '/relogin']
  if (known.includes(route)) throw httpError(405, `${route} 不支援 ${method}`)
  throw httpError(404, `沒有這個端點：${route}`)
}

/**
 * 註冊設定頁的 API。
 *
 * @param {object} ctx 宿主上下文（需要 webServer；configEditor / credentials 可有可無）。
 * @param {object} options
 * @param {object} options.cfg 目前的合併設定（lib/proxy.js 的 cfgOf 結果）。
 * @param {Function} options.snapshot 回傳插件內部狀態的 async 函式。
 * @param {string} [options.home] UM 工具家目錄（測試用覆寫）。
 * @returns {Function} disposer
 */
export function registerSettingsApi(ctx, options) {
  const handler = async (req, res) => {
    const url = typeof req?.url === 'string' ? req.url : ''
    const route = (url.split('?')[0] || '').slice(API_PREFIX.length) || '/'
    const method = String(req?.method || 'GET').toUpperCase()
    try {
      await dispatch(ctx, options, route, method, req, res)
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 500
      if (status >= 500) {
        try {
          ctx.logger?.warn?.(`${ENTRY_ID}: settings api ${method} ${route} failed: %s`, String((err && err.message) || err))
        } catch {
          /* 記錄失敗不影響回應 */
        }
      }
      sendJson(res, status, { ok: false, error: String((err && err.message) || err) })
    }
  }
  const dispose = ctx.webServer.register({ kind: 'prefix', path: API_PREFIX, handler })
  return typeof dispose === 'function' ? dispose : () => {}
}
