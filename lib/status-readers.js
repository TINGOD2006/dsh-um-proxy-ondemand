/**
 * dsh-um-proxy-ondemand —— 設定頁的唯讀狀態讀取器。
 *
 * 從設定頁後端（`settings-api.js`）抽出的純讀檔邏輯：token 到期、日誌健康
 * 快照、Duo 信任到期與用量摘要。它們只依賴 Node 標準庫與 `usage.js`，
 * 不碰 cordis context、不 spawn、不寫任何檔案——設定頁每次輪詢都可以安全
 * 重算（或以快照檔為準），也讓 `settings-api.js` 專心在 HTTP 路由與設定寫入。
 *
 * @module dsh-um-proxy-ondemand/status-readers
 */

import fs from 'node:fs'
import path from 'node:path'
import { readLedger, readLogUsage, summarise } from './usage.js'

/**
 * 從 `upstream-token`（JWT）讀到期時間。只解 payload，不驗簽 ——
 * 這裡只是給使用者看「還剩多久」，不是安全判斷。
 */
export function tokenInfo(file) {
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8').trim()
  } catch {
    return { present: false }
  }
  if (raw === '') return { present: false }
  const parts = raw.split('.')
  if (parts.length < 2) return { present: true, expiresAt: null }
  let payload
  try {
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
  } catch {
    return { present: true, expiresAt: null }
  }
  const exp = Number(payload?.exp)
  if (!Number.isFinite(exp) || exp <= 0) return { present: true, expiresAt: null }
  const expiresAt = Math.round(exp * 1000)
  return {
    present: true,
    expiresAt,
    remainingMs: expiresAt - Date.now(),
    expired: expiresAt <= Date.now(),
  }
}

/**
 * 讀看門狗留下的日誌快照。
 *
 * 快照由 `scripts/um_logs.py` 每 5 分鐘重寫一次，所以這裡只讀檔、不跑腳本：
 * 設定頁每 30 秒輪詢一次，不值得每次都開一個 Python。
 *
 * 順便判斷快照新不新。這是唯一「檢查器自己停擺」的訊號：看門狗不跑的時候
 * 檔案就凍在那裡，而凍住的快照看起來永遠是「沒有問題」。所以新鮮度只能由
 * 讀取端算，不能由寫入端自己宣告。
 */
export function readLogHealth(home, now = Date.now()) {
  const file = path.join(home, 'log-health.json')
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return { available: false, file }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { available: false, file }
  }
  const checkedAt = Number(parsed.checkedAt)
  const limit = Number(parsed.staleAfterSeconds) > 0 ? Number(parsed.staleAfterSeconds) : 15 * 60
  // 沒有 checkedAt 就無法證明新鮮，一律當成過期。
  const ageSeconds = Number.isFinite(checkedAt) ? Math.max(0, Math.round(now / 1000 - checkedAt)) : null
  return {
    available: true,
    file,
    ...parsed,
    ageSeconds,
    staleAfterSeconds: limit,
    stale: ageSeconds === null || ageSeconds > limit,
  }
}

/**
 * Duo「記住此裝置」cookie 的到期時間。
 *
 * `scripts/um_duo_trust.py` 在成功登入後（以及排程成功續期後）把到期秒數寫進
 * `renew-watchdog.duo-trust.json`；這裡只讀檔，設定頁輪詢不必再開 Chrome /
 * 開 sqlite。`expiresAt: null` 代表讀得到 cookie DB 但沒有 browsertrust cookie
 * （需要重新核准 Duo）；檔案不存在則是還沒讀過。
 */
export function readDuoTrust(home) {
  const file = path.join(home, 'renew-watchdog.duo-trust.json')
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return { available: false, file, expiresAt: null, readAt: null }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { available: false, file, expiresAt: null, readAt: null }
  }
  const expiresAt = Number(parsed.expiresAt)
  const readAt = Number(parsed.readAt)
  return {
    available: true,
    file,
    expiresAt: Number.isFinite(expiresAt) && expiresAt > 0 ? expiresAt : null,
    readAt: Number.isFinite(readAt) && readAt > 0 ? readAt : null,
  }
}

/**
 * 可見登入 helper（`scripts/um-visible-login.py`）的進度快照。
 *
 * phase：waiting（等背景讓出鎖）→ running（開咗 Chrome）→ succeeded／failed。
 * 讓設定頁在「已排隊接管」之後仍能看到結果（例如 lock_timeout），而不是
 * 只有 helper 自己的 log 知道。
 */
export function readVisibleLogin(home) {
  const file = path.join(home, 'renew-watchdog.visible-login.json')
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return { available: false, file, phase: null, error: null, requestedAt: null, updatedAt: null }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { available: false, file, phase: null, error: null, requestedAt: null, updatedAt: null }
  }
  const phases = new Set(['waiting', 'running', 'succeeded', 'failed'])
  const numberOrNull = (value) => (
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
  )
  return {
    available: true,
    file,
    phase: phases.has(parsed.phase) ? parsed.phase : null,
    error: typeof parsed.error === 'string' && parsed.error !== '' ? parsed.error : null,
    requestedAt: numberOrNull(parsed.requestedAt),
    updatedAt: numberOrNull(parsed.updatedAt),
  }
}

/**
 * 用量摘要。
 *
 * token 來自外掛自己的帳本（`um-usage.json`，記憶體優先，因為 host 每 15 秒才落盤）；
 * 請求次數來自看門狗掃 `proxy.log` 產生的 `um-log-usage.json`。兩者起點不同，
 * 所以分開回，卡片也會分開講。
 */
export function collectUsage(home, options = {}) {
  const now = options.now ?? Date.now()
  const ledger = options.usageStore?.ledger ?? readLedger(home, now)
  return {
    tokens: summarise(ledger, { now, days: options.days || 7, topModels: options.topModels || 5 }),
    requests: readLogUsage(home),
  }
}
