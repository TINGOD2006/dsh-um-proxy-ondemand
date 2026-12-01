/**
 * 用量帳本的純單元測試：不碰網路、不碰真實的家目錄。
 *
 * 用法： node test/usage_unit.mjs
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'

import {
  RECENT_LIMIT,
  createUsageStore,
  dayKey,
  emptyLedger,
  pickTokens,
  readLedger,
  readLogUsage,
  recordRequest,
  responseModelOf,
  summarise,
  usagePath,
  writeLedger,
} from '../lib/usage.js'

let failures = 0
const check = (label, fn) => {
  try {
    fn()
    console.log(`PASS  ${label}`)
  } catch (err) {
    failures += 1
    console.log(`FAIL  ${label}  — ${(err && err.message) || err}`)
  }
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'um-usage-unit-'))
const at = new Date(2026, 11, 1, 10, 0, 0).getTime()

check('新帳本有固定的形狀', () => {
  const ledger = emptyLedger(at)
  assert.equal(ledger.version, 2)
  assert.deepEqual(ledger.totals, { requests: 0, prompt: 0, completion: 0, total: 0, cache: 0, reasoning: 0, failed: 0 })
  assert.deepEqual(ledger.byModel, {})
  assert.deepEqual(ledger.byDay, {})
  assert.deepEqual(ledger.recent, [])
})

check('pickTokens 認得 OpenAI 形狀，prompt 已含快取就不再重複加', () => {
  assert.deepEqual(pickTokens({ prompt_tokens: 10, completion_tokens: 5 }), {
    prompt: 10,
    completion: 5,
    total: 15,
    cache: 0,
    reasoning: 0,
  })
  assert.deepEqual(pickTokens({ prompt_tokens: 17, total_tokens: 19, completion_tokens: 2 }), {
    prompt: 17,
    completion: 2,
    total: 19,
    cache: 0,
    reasoning: 0,
  })
})

check('pickTokens 對 DSH 五桶：inputTokens 不含快取，prompt 要加回來', () => {
  // 這一組是 2026-12-01 生產帳本裡的真實數字：input 334,162 + output 807 +
  // cacheRead 323,584 = totalTokens 658,553。舊版把 prompt 記成 334,162、
  // total 記成 658,553，兩個口徑相加才會出現「合計大一倍」。
  const tokens = pickTokens({
    inputTokens: 334162,
    outputTokens: 807,
    cacheReadTokens: 323584,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 658553,
  })
  assert.equal(tokens.prompt, 657746)
  assert.equal(tokens.completion, 807)
  assert.equal(tokens.total, 658553)
  assert.equal(tokens.cache, 323584)
})

check('pickTokens 把 cacheWrite 也算進 prompt', () => {
  const tokens = pickTokens({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 90 })
  assert.equal(tokens.prompt, 100)
  assert.equal(tokens.total, 105)
})

check('pickTokens 不再採信 totalTokens：合計一律由 prompt + completion 自己算', () => {
  // 只有 total 的物件沒有可信的拆法，寧可回 0 讓卡片直說，也不要瞎掰一半。
  assert.deepEqual(pickTokens({ total_tokens: 42 }), { prompt: 0, completion: 0, total: 0, cache: 0, reasoning: 0 })
})

check('pickTokens 對缺欄位、非有限值、負數一律回 0', () => {
  assert.deepEqual(pickTokens(null), { prompt: 0, completion: 0, total: 0, cache: 0, reasoning: 0 })
  assert.deepEqual(pickTokens({ prompt_tokens: NaN, completion_tokens: Infinity }), {
    prompt: 0,
    completion: 0,
    total: 0,
    cache: 0,
    reasoning: 0,
  })
  assert.deepEqual(pickTokens({ prompt_tokens: -5, completion_tokens: '9' }), {
    prompt: 0,
    completion: 0,
    total: 0,
    cache: 0,
    reasoning: 0,
  })
})

check('recordRequest 累加總數、模型與日期，且不改動輸入', () => {
  const base = emptyLedger(at)
  // entry.total 是攻擊性輸入：合計只能由 prompt + completion 算出來。
  const next = recordRequest(base, { at, model: 'M', prompt: 10, completion: 5, total: 999, cache: 7, ok: true }, at)
  assert.equal(base.totals.requests, 0, '原帳本不能被改')
  assert.equal(next.totals.requests, 1)
  assert.equal(next.totals.prompt, 10)
  assert.equal(next.totals.completion, 5)
  assert.equal(next.totals.total, 15, 'total 必須是 prompt + completion，不是傳進來的值')
  assert.equal(next.totals.cache, 7)
  assert.equal(next.byModel.M.requests, 1)
  assert.equal(next.byDay[dayKey(at)].total, 15)
  assert.equal(next.recent.length, 1)
  assert.equal(next.recent[0].model, 'M')
})

check('recordRequest 累加時 failed 不會變成 NaN', () => {
  let ledger = recordRequest(emptyLedger(at), { at, model: 'M', prompt: 1, completion: 1 }, at)
  ledger = recordRequest(ledger, { at, model: 'M', prompt: 1, completion: 1, ok: false }, at)
  assert.equal(ledger.totals.failed, 1)
  assert.equal(ledger.totals.requests, 2)
})

check('recordRequest 把失敗記進 failed，並把沒有模型的請求記成 unknown', () => {
  const ledger = recordRequest(emptyLedger(at), { at, ok: false }, at)
  assert.equal(ledger.totals.failed, 1)
  assert.equal(ledger.byModel.unknown.requests, 1)
})

check('recent 只留最後 RECENT_LIMIT 筆', () => {
  let ledger = emptyLedger(at)
  for (let index = 0; index < RECENT_LIMIT + 5; index += 1) {
    ledger = recordRequest(ledger, { at: at + index, model: 'M', prompt: index, completion: 0 }, at + index)
  }
  assert.equal(ledger.recent.length, RECENT_LIMIT)
  assert.equal(ledger.recent[ledger.recent.length - 1].prompt, RECENT_LIMIT + 4)
})

check('summarise 補齊最近 N 天（沒有資料的日子回 0），並依 tokens 排序模型', () => {
  let ledger = emptyLedger(at)
  ledger = recordRequest(ledger, { at, model: 'small', prompt: 1, completion: 0 }, at)
  ledger = recordRequest(ledger, { at, model: 'big', prompt: 100, completion: 0 }, at)
  const summary = summarise(ledger, { now: at, days: 7, topModels: 5 })
  assert.equal(summary.byDay.length, 7)
  assert.equal(summary.byDay[6].day, dayKey(at))
  assert.equal(summary.models[0].model, 'big')
  assert.equal(summary.hasUsage, true)
  assert.equal(summary.totals.requests, 2)
})

check('summarise 在完全沒有 usage 時 hasUsage 為 false', () => {
  const ledger = recordRequest(emptyLedger(at), { at, model: 'M' }, at)
  assert.equal(summarise(ledger, { now: at }).hasUsage, false)
})

check('dayKey 用本地日期，跨午夜會換日', () => {
  const before = new Date(2026, 11, 1, 23, 59, 0).getTime()
  const after = new Date(2026, 11, 2, 0, 1, 0).getTime()
  assert.equal(dayKey(before), '2026-12-01')
  assert.equal(dayKey(after), '2026-12-02')
})

check('responseModelOf 只從 replayState.response.responseModel 取字串', () => {
  assert.equal(responseModelOf({ replayState: { response: { responseModel: 'DeepSeek-V4.1' } } }), 'DeepSeek-V4.1')
  assert.equal(responseModelOf({ replayState: {} }), '')
  assert.equal(responseModelOf(null), '')
  assert.equal(responseModelOf({ replayState: { response: { responseModel: 'x'.repeat(300) } } }), '')
})

check('帳本寫入後讀得回來；壞檔回全新帳本', () => {
  const ledger = recordRequest(emptyLedger(at), { at, model: 'M', prompt: 3, completion: 1, cache: 2 }, at)
  assert.equal(writeLedger(home, ledger), true)
  const loaded = readLedger(home, at)
  assert.equal(loaded.totals.requests, 1)
  assert.equal(loaded.byModel.M.total, 4)
  assert.equal(loaded.byModel.M.cache, 2)
  fs.writeFileSync(usagePath(home), '{not json')
  assert.equal(readLedger(home, at).totals.requests, 0)
})

check('v1 帳本就地修好：真實 prompt = total - completion，快取就是差額', () => {
  // 這組是 2026-12-01 帳本的真實數字。v1 的 total 是對的（= totalTokens），
  // prompt 少算了快取，所以那一段歷史可以精確還原，不必丟掉。
  fs.writeFileSync(
    usagePath(home),
    JSON.stringify({
      version: 1,
      since: at,
      totals: { requests: 230, prompt: 759775, completion: 111506, total: 118784881, failed: 0 },
      byModel: { M: { requests: 230, prompt: 759775, completion: 111506, total: 118784881 } },
      byDay: { '2026-12-01': { requests: 230, prompt: 759775, completion: 111506, total: 118784881 } },
      recent: [{ at, model: 'M', prompt: 334162, completion: 807, total: 658553, ok: true }],
    }),
  )
  const ledger = readLedger(home, at)
  assert.equal(ledger.version, 2)
  assert.equal(ledger.totals.prompt, 118784881 - 111506)
  assert.equal(ledger.totals.completion, 111506)
  assert.equal(ledger.totals.total, 118784881)
  assert.equal(ledger.totals.cache, 118784881 - 111506 - 759775, '快取＝真實 prompt 減去 v1 記的 prompt')
  assert.equal(ledger.byDay['2026-12-01'].cache, ledger.totals.cache)
  assert.equal(ledger.recent[0].prompt, 658553 - 807)
  assert.equal(ledger.recent[0].cache, 658553 - 807 - 334162)
})

check('readLogUsage 沒有檔案時回 available:false', () => {
  const result = readLogUsage(home)
  assert.equal(result.available, false)
  assert.match(result.file, /um-log-usage\.json$/)
})

check('createUsageStore 第一筆立刻落盤，之後才節流', () => {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'um-usage-store-'))
  let clock = at
  const store = createUsageStore(target, { now: () => clock, minIntervalMs: 15000 })
  store.record({ at: clock, model: 'M', prompt: 5, completion: 5 })
  assert.equal(fs.existsSync(usagePath(target)), true, '重啟後的第一筆不該等節流')
  assert.equal(readLedger(target, clock).totals.requests, 1)

  clock += 1000
  store.record({ at: clock, model: 'M', prompt: 1, completion: 1 })
  assert.equal(readLedger(target, clock).totals.requests, 1, '15 秒內只留在記憶體')
  assert.equal(store.ledger.totals.requests, 2)

  clock += 15000
  store.record({ at: clock, model: 'M', prompt: 1, completion: 0 })
  assert.equal(readLedger(target, clock).totals.requests, 3, '過了節流視窗就落盤')

  store.record({ at: clock, model: 'M', prompt: 1, completion: 0 })
  assert.equal(store.flush(), true)
  assert.equal(readLedger(target, clock).totals.requests, 4)
  fs.rmSync(target, { recursive: true, force: true })
})

fs.rmSync(home, { recursive: true, force: true })

console.log(failures === 0 ? '\n==== ALL PASS ====' : `\n${failures} FAILED`)
process.exit(failures === 0 ? 0 : 1)
