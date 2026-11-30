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
  assert.equal(ledger.version, 1)
  assert.deepEqual(ledger.totals, { requests: 0, prompt: 0, completion: 0, total: 0, failed: 0 })
  assert.deepEqual(ledger.byModel, {})
  assert.deepEqual(ledger.byDay, {})
  assert.deepEqual(ledger.recent, [])
})

check('pickTokens 認得 snake_case、camelCase 與 input/output 寫法', () => {
  assert.deepEqual(pickTokens({ prompt_tokens: 10, completion_tokens: 5 }), { prompt: 10, completion: 5, total: 15 })
  assert.deepEqual(pickTokens({ promptTokens: 7, completionTokens: 3 }), { prompt: 7, completion: 3, total: 10 })
  assert.deepEqual(pickTokens({ input_tokens: 4, output_tokens: 2 }), { prompt: 4, completion: 2, total: 6 })
})

check('pickTokens 只有 total 時保留 total，不假裝拆得開', () => {
  const tokens = pickTokens({ total_tokens: 42 })
  assert.equal(tokens.prompt, 0)
  assert.equal(tokens.completion, 0)
  assert.equal(tokens.total, 42)
})

check('pickTokens 對缺欄位、非有限值、負數一律回 0', () => {
  assert.deepEqual(pickTokens(null), { prompt: 0, completion: 0, total: 0 })
  assert.deepEqual(pickTokens({ prompt_tokens: NaN, completion_tokens: Infinity }), { prompt: 0, completion: 0, total: 0 })
  assert.deepEqual(pickTokens({ prompt_tokens: -5, completion_tokens: '9' }), { prompt: 0, completion: 0, total: 0 })
})

check('recordRequest 累加總數、模型與日期，且不改動輸入', () => {
  const base = emptyLedger(at)
  const next = recordRequest(base, { at, model: 'M', prompt: 10, completion: 5, total: 15, ok: true }, at)
  assert.equal(base.totals.requests, 0, '原帳本不能被改')
  assert.equal(next.totals.requests, 1)
  assert.equal(next.totals.prompt, 10)
  assert.equal(next.totals.completion, 5)
  assert.equal(next.totals.total, 15)
  assert.equal(next.byModel.M.requests, 1)
  assert.equal(next.byDay[dayKey(at)].total, 15)
  assert.equal(next.recent.length, 1)
  assert.equal(next.recent[0].model, 'M')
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
  const ledger = recordRequest(emptyLedger(at), { at, model: 'M', prompt: 3, completion: 1 }, at)
  assert.equal(writeLedger(home, ledger), true)
  const loaded = readLedger(home, at)
  assert.equal(loaded.totals.requests, 1)
  assert.equal(loaded.byModel.M.total, 4)
  fs.writeFileSync(usagePath(home), '{not json')
  assert.equal(readLedger(home, at).totals.requests, 0)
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
