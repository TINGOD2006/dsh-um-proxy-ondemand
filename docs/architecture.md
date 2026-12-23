# 架構與邊界（2026-12-17）

這份文件只描述「哪個檔案擁有什麼決定」，避免同一個邏輯被兩三個地方各寫一份。
細節與歷史見 `README.md`；效能評估見 [`rust-rewrite.md`](rust-rewrite.md)。

## 四個執行體

| 執行體 | 程式 | 擁有什麼 |
| --- | --- | --- |
| DSH Host（Node／Electron） | `lib/index.js`、`lib/settings-api.js`、`lib/proxy.js`、`lib/schedules.js` | `llm/stream` 攔截、代理行程生命週期、設定頁 HTTP API、背景排程管理。 |
| DSH 設定頁（瀏覽器） | `lib/client.js`（手寫 React，無建置） | 只輪詢同源 `/um-proxy-ondemand/api/*`、顯示狀態、送設定；所有狀態由 host 算。 |
| 續期工具鏈（Python，獨立於 host） | `scripts/um-renew.py`、`um-visible-login.py`、`um_duo_trust.py`、`um_recovery_state.py`、`um_setup_script.py`、`um_hidden_window.py`、`um_logs.py` | 每 5 分鐘的排程看門狗、可見登入接管、Duo 信任到期讀取、共享復原狀態、`um_opencode_setup.py` 的 home／vendor 解析、隱藏桌面 Chrome、日誌輪替。 |
| 本機代理（Python，單檔） | `vendor/um_opencode_setup.py`（家目錄同版本） | OpenAI 相容 HTTP/SSE 代理、token watchdog、401 後的背景復原 campaign、瀏覽器自動登入。 |

另外兩個 PowerShell 檔只做 Windows Task Scheduler 的查詢／註冊／移除
（`scripts/um-scheduled-tasks.ps1` 給 JS 呼叫、`um-recover.ps1` 給人用）。

## 請求路徑

```
DSH llm/stream
  └─ lib/index.js：非 um-genai → next()
                    um-genai   → async generator：等 ensureProxy（按需喚醒）
                                 → 原樣 yield 上游 chunk，順便記用量／錯誤分類
  └─ lib/proxy.js：ensureProxy(detached pythonw.exe serve --port 8788)

DSH → http://127.0.0.1:8788/v1/chat/completions
  └─ vendor um_opencode_setup.py：Authorization（本機 key）→ 加 UM Bearer
                                    → 上游 SSE 邊讀邊寫；401 啟動背景復原 campaign
```

`alwaysOn: true` 時 `lib/index.js` 在啟動、每 30 秒 watchdog 都確保代理存在，
宿主退出也不殺代理；代理活著時 token watchdog 每 60 秒（剩不到 30 分鐘）
或 300 秒（token 還久）檢查 gateway。

## 共享狀態檔（`~/.um-opencode/`）

| 檔案 | 擁有者 | 說明 |
| --- | --- | --- |
| `renew-watchdog.lock` | 排程看門狗、可見登入 helper、代理 campaign | 同一把 OS 檔案鎖，避免同時開兩次登入。 |
| `renew-watchdog.state.json` | `um_recovery_state.py`／vendor 內嵌同協議 | `phase`、`owner`、`attempt`、`deadlineAt`、`nextAttemptAt`、`lastError` 等；不含 token。 |
| `renew-watchdog.last-success` | 成功續期的人 | 續期時鐘；`iat` 重新登入不會前進。 |
| `renew-watchdog.last-fail` | `um-renew.py` | 失敗退避。 |
| `renew-watchdog.login-required` | `um-renew.py`／可見登入 | 需要人處理的時間戳。 |
| `renew-watchdog.takeover` | `um-visible-login.py` | 可見登入請求背景讓出鎖的短命 marker；超過 10 分鐘視為過期。 |
| `renew-watchdog.visible-login.json` | `um-visible-login.py` → `/status.relogin` | 可見登入進度（waiting／running／succeeded／failed、error）；讓設定頁在「已排隊接管」之後仍看到結果。 |
| `renew-watchdog.duo-trust.json` | `um_duo_trust.py` | Duo `browsertrust|…` cookie 的到期時間（只存到期與讀取時間）。 |
| `upstream-token` | 登入腳本 | UM JWT。 |
| `local-api-key` | 安裝器 | 本機代理 key。 |
| `ondemand-8788.state.json` | `lib/proxy.js` | 目前代理 PID／最後使用時間，節流落盤。 |
| `log-health.json`、`um-log-usage.json` | `um_logs.py`、`um-usage.py` | 看門狗／用量快照，設定頁唯讀。 |

## 不變量與讀取方向

- 設定頁前端**不直接**讀檔或跑行程：所有資料來自 `/um-proxy-ondemand/api/*`，
  唯讀狀態由 `lib/status-readers.js` 讀檔或 host cache 計算。
- `/status` 的代理健康／`session` 來自 `lib/settings-api.js` 的
  `gatewayStatus()`；它讀 `/diagnostics`，需要時以 5 秒 timeout 探 `?probe=1`，
  終端狀態快取 60 秒。
- `renew-watchdog.state.json` 的手冊：代理 campaign 擁有 `owner: proxy`，
  排程擁有 `scheduled`，可見登入擁有 `manual`。可見登入等待鎖之前先寫
  `takeover`，背景 campaign 的 `auto_login` 每 0.8 秒輪詢它，看到就釋放鎖。
- 排程看門狗持有鎖做 login 時亦會用 watcher 輪詢 takeover；見到 marker 就殺 login
  子程序並拋 `LoginCancelled`，不寫失敗退避，鎖立即交給可見登入 helper。
- 任何「續期成功」都必須由 gateway 實測 token 為 HTTP 200 才算；單看 JWT
  `exp` 不夠（見 README 2026-10-25 事故）。
- 「已輸出」的界線由 `lib/index.js` 的 `chunkHasOutput()` 定：`text-delta`／
  `reasoning-delta` 有非空 `text`、`tool-call-delta` 有 name 或 args、或 `block-end`。
  在這之前上游中斷（`stream ended without finish_reason` 或代理的
  `[um_request_outcome_unknown]`）會改標成 `UM_UPSTREAM_UNREACHABLE`，由 DSH 3 秒後
  重試；之後任何失敗才是不可重試的 `UM_REQUEST_OUTCOME_UNKNOWN`。

## 改動落點

| 想改什麼 | 去哪 |
| --- | --- |
| provider 重試政策、逾時 | `lib/retry-policy.js`（唯一來源） |
| 喚醒、停止、PID／狀態檔 | `lib/proxy.js`、`lib/process.js` |
| 設定頁欄位／設定寫入 | `lib/settings-api.js` 的 `FIELD_SPECS`＋`dispatch()`；前端表單是由欄位描述生成 |
| 復原卡片、Duo 提醒 | `lib/settings-api.js` 的 `collectStatus()`＋`lib/client.js` 的 `RecoveryCard` |
| 續期決策、背景登入 | `scripts/um-renew.py`；瀏覽器自動化在 `vendor/um_opencode_setup.py` |
| 排程 | `lib/schedules.js`＋`scripts/um-scheduled-tasks.ps1` |

## 前端共用 hook

`lib/client.js` 內所有輪詢卡片（`/status`、`/logs`、`/usage`）共用
`usePolledJson(path, intervalMs)`：失敗時保留上一份成功資料、只更新錯誤訊息；
`reload()` 重抓。短暫成功訊息共用 `useAutoClear(value, clear, ms)`。
新增輪詢卡片請重用這兩個 hook，不要再複製 `setInterval`／`aliveRef` 區塊。

## 測試對應

- JS 單元：`test/efficiency_unit.mjs`（輪詢與喚醒邏輯）、`paths_unit.mjs`、
  `usage_unit.mjs`、`retry_policy_unit.mjs`、`schedules_unit.mjs`、
  `client_bundle.test.mjs`（設定頁 bundle 載入契約）。
- 設定頁 host API：`test/settings_api.test.mjs`（純 mock ctx，不碰真 profile）。
- 代理／復原：`test/proxy_stability.test.mjs`、`test/session_recovery_stability.py`、
  `test/recovery_blackbox_stability.py`（真實代理子程序＋假 gateway）。
- 續期腳本：`test/renew_stability.py`、`test/visible_login_stability.py`、
  `test/duo_trust_stability.py`、`test/recovery_state_stability.py`。
- 其他：`test/logs_stability.py`、`test/scripts_stability.py`、`always_on.mjs` 等。
