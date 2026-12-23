/**
 * DSH provider 的重試與串流政策（JS 與設定頁共用的唯一來源）。
 *
 * 為什麼是 3 秒 × 60 次：使用者的訴求是登入狀態掉了之後，每個請求最多等
 * 3 分鐘；DSH 的 llm-retry 會在失敗的那一步邊界做耐久重試，每次重試都是
 * 同一個 step 從頭開始。把重試交給 DSH（而不是代理內再包一層）可以保留
 * 會話紀錄、支援取消，而且不會對已輸出內容的 POST 重放。
 *
 * - 只重試「尚未輸出任何可見內容」的失敗：本地代理的背景續期 503、
 *   閘道 503 no healthy upstream、代理在送出前就失敗的 502，以及送出後但在
 *   第一個可見 chunk 前上游斷線（DSH 看到 stream ended without finish_reason／
 *   [um_request_outcome_unknown]，被 dshFailure 改標成 UM_UPSTREAM_UNREACHABLE）。
 *   一般的 SERVER/TRANSPORT/TIMEOUT 不在清單裡：POST 可能已送達上游。已輸出
 *   文字／推理／工具參數的請求一律改標成 UM_REQUEST_OUTCOME_UNKNOWN，不重試。
 * - backoff 固定 3 秒（initial=max=3000, jitter=0），本外掛產生的可重試
 *   失敗帶 3 秒 providerRetryAfterMs，60 次重試約 180 秒。
 * - HTTP 429（RATE_LIMIT）不列入自動重試：沒有 Retry-After 時固定每 3 秒
 *   重送 61 次反而可能造成風暴；交由 DSH/使用者依伺服器提示重試。
 * - 上限是有限次數（normal mode），取消或重啟會由 DSH 的耐久會話接手。
 *
 * @module dsh-um-proxy-ondemand/retry-policy
 */

export const UM_RETRY_INTERVAL_MS = 3000
export const UM_RETRY_MAX_RETRIES = 60
export const UM_RETRY_WINDOW_MS = UM_RETRY_INTERVAL_MS * UM_RETRY_MAX_RETRIES

/** 30 分鐘：遠高於 DSH 預設的 5 分鐘，長推理不必因為沒吐 token 被砍。 */
export const UM_STREAM_IDLE_TIMEOUT_MS = 30 * 60 * 1000

/**
 * OpenAI SDK 的預設請求逾時是 10 分鐘；長推理可能在收到 response headers
 * 前就超過，因此 provider 也要明設 timeoutMs，而不是只拉高 stream idle。
 */
export const UM_PROVIDER_TIMEOUT_MS = 60 * 60 * 1000

export const UM_DSH_HEADERS = Object.freeze({ 'X-UM-Retry-Owner': 'dsh' })

/**
 * 只有「重試安全」的 code 才進來。UM_REQUEST_OUTCOME_UNKNOWN 永遠不在這裡，
 * 避免已輸出內容或工具呼叫被重複執行。
 */
export const UM_RETRYABLE_CODES = Object.freeze([
  'UM_SESSION_RENEWING',
  'UM_BACKEND_UNAVAILABLE',
  'UM_UPSTREAM_UNREACHABLE',
])

export const UM_RETRY_POLICY = Object.freeze({
  mode: 'normal',
  maxRetries: UM_RETRY_MAX_RETRIES,
  retryableCodes: UM_RETRYABLE_CODES,
  backoff: Object.freeze({
    initialDelayMs: UM_RETRY_INTERVAL_MS,
    maxDelayMs: UM_RETRY_INTERVAL_MS,
    jitterRatio: 0,
  }),
})

/** 回傳可安全寫進 YAML 的獨立副本（不能把 module 的 frozen 物件交出去）。 */
export function defaultRetryPolicy() {
  return {
    mode: UM_RETRY_POLICY.mode,
    maxRetries: UM_RETRY_POLICY.maxRetries,
    retryableCodes: [...UM_RETRY_POLICY.retryableCodes],
    backoff: { ...UM_RETRY_POLICY.backoff },
  }
}

const LEGACY_CODES = ['SERVER', 'RATE_LIMIT', 'UM_SESSION_RENEWING']

/** 判斷是否是本外掛舊版寫入的預設 policy（只有它才自動升級）。 */
export function isLegacyRetryPolicy(policy) {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) return false
  if (policy.mode !== 'normal' || policy.maxRetries !== 2) return false
  if (policy.backoff !== undefined) return false
  const keys = Object.keys(policy).sort()
  if (keys.join(',') !== 'maxRetries,mode,retryableCodes') return false
  if (!Array.isArray(policy.retryableCodes)) return false
  const codes = [...new Set(policy.retryableCodes)].sort()
  return codes.length === LEGACY_CODES.length &&
    codes.every((code, index) => code === [...LEGACY_CODES].sort()[index])
}

/**
 * 計算 provider 要補上的 policy。
 * undefined = 使用者自訂（保留）；舊版預設或缺失 = 換成新版預設。
 */
export function retryPolicyUpgrade(previous) {
  if (previous === undefined || previous === null) return defaultRetryPolicy()
  if (isLegacyRetryPolicy(previous)) return defaultRetryPolicy()
  return undefined
}

/** 這個 failure code 是否在可安全重試的清單內。 */
export function isRetryableCode(code) {
  return typeof code === 'string' && UM_RETRYABLE_CODES.includes(code)
}

/**
 * 把 provider 的 retryPolicy 正規化：回傳一個 3 秒固定間隔的副本，或 null
 * 表示它是使用者自訂/不完整，不該由我們改寫。主要給設定頁狀態顯示與測試用。
 */
export function effectiveRetryInterval(policy) {
  if (!policy || typeof policy !== 'object') return null
  if (policy.mode !== 'normal' || !Number.isInteger(policy.maxRetries)) return null
  if (!Array.isArray(policy.retryableCodes)) return null
  const codes = [...new Set(policy.retryableCodes)].sort()
  const expected = [...UM_RETRYABLE_CODES].sort()
  if (codes.length !== expected.length || codes.some((code, index) => code !== expected[index])) return null
  if (policy.backoff?.initialDelayMs !== UM_RETRY_INTERVAL_MS ||
      policy.backoff?.maxDelayMs !== UM_RETRY_INTERVAL_MS ||
      policy.backoff?.jitterRatio !== 0) return null
  return UM_RETRY_INTERVAL_MS
}
