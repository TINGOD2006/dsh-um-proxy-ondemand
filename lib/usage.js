import fs from 'node:fs'
import path from 'node:path'

/**
 * 反代用量帳本。
 *
 * 兩件事分開記，因為兩個來源的起點不同：
 *
 *   - **token**：只有 DSH 的 `llm/stream` 會帶 `type: "usage"` 區塊，而外掛本來
 *     就包在那一層，所以順手記下來。沒有歷史——帳本從第一次請求開始累積。
 *   - **請求次數**：`proxy.log` 只有存取行（`"POST /v1/chat/completions" 200`），
 *     沒有 token，但可以回填歷史。那份由 `scripts/um-usage.py` 掃日誌產生，
 *     寫在另一個檔案，避免兩個行程同時改同一個 JSON。
 *
 * 分檔是刻意的：host 寫 `um-usage.json`，看門狗寫 `um-log-usage.json`，
 * 沒有人需要跨行程鎖。
 */

/** 帳本格式版本；欄位不相容時直接重來，不要嘗試遷移統計數字。 */
export const USAGE_VERSION = 1

/** `recent` 只留最近幾筆：它是除錯用的尾巴，不是報表。 */
export const RECENT_LIMIT = 50

/** 落盤節流：用量是統計，掉最後 15 秒不影響判斷，但能省掉每次請求的寫檔。 */
export const WRITE_MIN_INTERVAL_MS = 15000

/** 帳本檔（host 寫）。 */
export function usagePath(home) {
  return path.join(home, 'um-usage.json')
}

/** 請求次數檔（看門狗寫）。 */
export function logUsagePath(home) {
  return path.join(home, 'um-log-usage.json')
}

function emptyBucket() {
  return { requests: 0, prompt: 0, completion: 0, total: 0 }
}

/** 全新帳本。 */
export function emptyLedger(now = Date.now()) {
  return {
    version: USAGE_VERSION,
    since: Math.round(now),
    totals: { ...emptyBucket(), failed: 0 },
    byModel: {},
    byDay: {},
    recent: [],
  }
}

function counter(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.round(number) : 0
}

/** 把任何來源（手改、舊版）補成完整形狀，缺欄位不炸。 */
function normalise(parsed, now) {
  const base = emptyLedger(now)
  if (!parsed || typeof parsed !== 'object') return base
  const totals = { ...base.totals, ...(parsed.totals || {}) }
  for (const key of Object.keys(base.totals)) totals[key] = counter(totals[key])
  const byModel = {}
  for (const [model, bucket] of Object.entries(parsed.byModel || {})) {
    if (!bucket || typeof bucket !== 'object') continue
    byModel[model] = {
      requests: counter(bucket.requests),
      prompt: counter(bucket.prompt),
      completion: counter(bucket.completion),
      total: counter(bucket.total),
    }
  }
  const byDay = {}
  for (const [day, bucket] of Object.entries(parsed.byDay || {})) {
    if (!bucket || typeof bucket !== 'object') continue
    byDay[day] = {
      requests: counter(bucket.requests),
      prompt: counter(bucket.prompt),
      completion: counter(bucket.completion),
      total: counter(bucket.total),
    }
  }
  return {
    version: USAGE_VERSION,
    since: counter(parsed.since) || Math.round(now),
    totals,
    byModel,
    byDay,
    recent: Array.isArray(parsed.recent) ? parsed.recent.filter(entry => entry && typeof entry === 'object').slice(-RECENT_LIMIT) : [],
  }
}

/** 讀帳本；壞檔或不存在就回一份新的（統計掉了比拋錯好）。 */
export function readLedger(home, now = Date.now()) {
  try {
    return normalise(JSON.parse(fs.readFileSync(usagePath(home), 'utf8')), now)
  } catch {
    return emptyLedger(now)
  }
}

/**
 * 把 provider 回報的 usage 區塊翻成三個數字。
 *
 * 不同 adapter 用不同欄位名（OpenAI 是 `prompt_tokens`，有些用 camelCase 或
 * `input_tokens`），所以逐一嘗試而不是只認一種。
 */
export function pickTokens(usage) {
  const num = value => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null)
  const first = names => {
    for (const name of names) {
      const value = num(usage?.[name])
      if (value !== null) return value
    }
    return 0
  }
  const prompt = first(['prompt_tokens', 'promptTokens', 'input_tokens', 'inputTokens'])
  const completion = first(['completion_tokens', 'completionTokens', 'output_tokens', 'outputTokens'])
  const reported = num(usage?.total_tokens ?? usage?.totalTokens)
  return { prompt, completion, total: Math.max(prompt + completion, reported ?? 0) }
}

/** 本地日期 `YYYY-MM-DD`。 */
export function dayKey(ms) {
  const date = new Date(ms)
  const pad = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * `finish` 區塊裡供應商實際回傳的模型 id。
 * 路徑與 DSH 的 replayState 契約一致（`response.responseModel`）。
 */
export function responseModelOf(chunk) {
  const value = chunk?.replayState?.response?.responseModel
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return trimmed.length > 0 && trimmed.length <= 256 ? trimmed : ''
}

/** 記一次請求；回傳新帳本，不改動傳進來的物件。 */
export function recordRequest(ledger, entry, now = Date.now()) {
  const base = ledger && ledger.version === USAGE_VERSION ? ledger : emptyLedger(now)
  const prompt = counter(entry?.prompt)
  const completion = counter(entry?.completion)
  const total = Math.max(prompt + completion, counter(entry?.total))
  const ok = entry?.ok !== false
  const model = typeof entry?.model === 'string' && entry.model.trim() !== '' ? entry.model.trim().slice(0, 128) : 'unknown'
  const at = counter(entry?.at) || Math.round(now)
  const day = dayKey(at)
  const add = bucket => {
    bucket.requests += 1
    bucket.prompt += prompt
    bucket.completion += completion
    bucket.total += total
    return bucket
  }
  const next = {
    version: USAGE_VERSION,
    since: base.since,
    totals: add({ ...base.totals }),
    byModel: { ...base.byModel },
    byDay: { ...base.byDay },
    recent: [...base.recent],
  }
  if (!ok) next.totals.failed += 1
  next.byModel[model] = add({ ...emptyBucket(), ...(next.byModel[model] || {}) })
  next.byDay[day] = add({ ...emptyBucket(), ...(next.byDay[day] || {}) })
  next.recent.push({ at, model, prompt, completion, total, ok })
  next.recent = next.recent.slice(-RECENT_LIMIT)
  return next
}

/** 最近 `days` 天的日期鍵，由舊到新。 */
function lastDays(days, now) {
  const keys = []
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    keys.push(dayKey(now - offset * 86400000))
  }
  return keys
}

/** 給設定頁的摘要：總數、最近 N 天、前幾名模型、最近幾筆。 */
export function summarise(ledger, options = {}) {
  const now = options.now ?? Date.now()
  const days = Math.max(1, Math.min(365, Number(options.days) || 7))
  const topModels = Math.max(1, Math.min(50, Number(options.topModels) || 5))
  const source = ledger && ledger.version === USAGE_VERSION ? ledger : emptyLedger(now)
  const byDay = lastDays(days, now).map(day => ({
    day,
    ...emptyBucket(),
    ...(source.byDay[day] || {}),
  }))
  const models = Object.entries(source.byModel)
    .map(([model, bucket]) => ({ model, ...emptyBucket(), ...bucket }))
    .sort((a, b) => b.total - a.total || b.requests - a.requests)
    .slice(0, topModels)
  return {
    since: source.since,
    totals: { ...source.totals },
    byDay,
    models,
    recent: [...source.recent].slice(-10).reverse(),
    // provider 若從不回報 usage，總數會一直是 0——讓卡片能直說，而不是畫一個 0。
    hasUsage: source.totals.total > 0,
  }
}

/** 原子寫回。 */
export function writeLedger(home, ledger) {
  const file = usagePath(home)
  const temporary = `${file}.${process.pid}.tmp`
  try {
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(temporary, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
    fs.renameSync(temporary, file)
    return true
  } catch {
    try {
      fs.unlinkSync(temporary)
    } catch {
      /* 已經不見了 */
    }
    return false
  }
}

/**
 * 節流寫入的帳本。請求路徑上只改記憶體，最多每 `minIntervalMs` 落盤一次；
 * 外掛卸載時呼叫 `flush()` 補上最後一筆。
 */
export function createUsageStore(home, options = {}) {
  const now = options.now ?? Date.now
  const minIntervalMs = Number(options.minIntervalMs) > 0 ? Number(options.minIntervalMs) : WRITE_MIN_INTERVAL_MS
  let ledger = options.ledger ?? readLedger(home, now())
  let timer = null
  // -Infinity 讓啟動後的第一筆立刻落盤：重開 DSH 之後的第一個請求不該只存在
  // 記憶體裡等 15 秒。之後才進入節流。
  let lastWrite = -Infinity

  const flush = () => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    const ok = writeLedger(home, ledger)
    if (ok) lastWrite = now()
    return ok
  }

  const record = entry => {
    ledger = recordRequest(ledger, entry, now())
    const wait = minIntervalMs - (now() - lastWrite)
    if (wait <= 0) flush()
    else if (timer === null) {
      timer = setTimeout(flush, wait)
      if (typeof timer.unref === 'function') timer.unref()
    }
    return ledger
  }

  return {
    record,
    flush,
    get ledger() {
      return ledger
    },
    get path() {
      return usagePath(home)
    },
  }
}

/** 讀看門狗掃出來的請求次數；沒有就回 `available: false`。 */
export function readLogUsage(home) {
  const file = logUsagePath(home)
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { available: false, file }
    return { available: true, file, ...parsed }
  } catch {
    return { available: false, file }
  }
}
