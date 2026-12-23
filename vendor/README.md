# vendor/

## `um_opencode_setup.py`

UM 校內發放的單檔工具：安裝器、本機 OpenAI 相容代理、OpenCode 啟動器、診斷與移除，全部在一個檔案裡（Python 3.10+，只用標準庫）。

**為什麼放在這裡**：這個外掛只是它的生命週期管理器（喚醒、閒置停止、續期、隱藏桌面登入、設定頁）。沒有這個腳本，外掛裝起來不會有任何行為。原本它只存在於每台機器的 `~/.um-opencode/`，所以新機器裝完外掛必定失敗 —— 現在附一份在這裡當後備。

**載入順序**（見 `lib/paths.js` 的 `resolveScript()`）：

1. `UM_OPENCODE_HOME` 或 `~/.um-opencode/um_opencode_setup.py` —— 若含本外掛的復原協議 markers 就優先。
2. 本目錄的副本 —— 家目錄沒有，或家目錄那份是缺協議的舊版時使用（避免新 DSH 政策配上舊代理）。
3. 兩邊都沒有 → `lib/proxy.js` 的預檢丟出 `proxy script not found: <路徑>`。

腳本自己的資料（token、`credentials.dat`、`proxy.log`、狀態檔）仍然寫在 `~/.um-opencode/`，不會寫進這個目錄。

**更新方式**：把新版覆蓋到 `vendor/um_opencode_setup.py`，同時更新下面的雜湊，然後 commit。

**本專案的改動**

- DSH 聊天 POST 由 DSH 的 `llm-retry` 負責（3 秒 × 最多 60 次）；代理不重送。其他呼叫端遇到 502／503／504 最多重試 3 次（1、3、6 秒退避），POST 只有在 TCP/TLS 尚未送出（`UpstreamConnectError`）才重試。`/diagnostics?probe=1` 只探一次。
- SSE 收到資料即轉送。回應開始後若上游中斷，代理會關閉串流。重用本機 HTTP 連線時，每個請求都重新判斷回應狀態。
- 上游重用 TLS 設定，TCP/TLS 建立階段 10 秒；模型回覆的 socket 讀逾時由 `UM_UPSTREAM_READ_TIMEOUT_SECONDS` 控制（預設 2100 秒，對齊 30 分鐘串流閒置 + 餘裕）。
- 401 時啟動**單一背景復原 campaign**（約 180 秒窗口；先 silent capture 15 秒，再一次或多次 `auto_login` 每次最多 75 秒、失敗等 3／6／10 秒），HTTP 立即回 `503 um_session_renewing` + `Retry-After: 3`，不阻塞請求執行緒；同一個 stale token 的後續重試直接回 503，不再打 UM。campaign 與排程看門狗共用 `renew-watchdog.lock`；取得鎖後**無條件**用 gateway 實測目前 token（處理重登拿回同一個 JWT）。只有 `probe is True` 才寫入 token；成功更新 `renew-watchdog.last-success` 並清 `login-required`。整個窗口仍失敗才回 `401 um_session_expired`。
- 代理、`scripts/um-renew.py` 與 `scripts/um-visible-login.py` 共用 `renew-watchdog.state.json`（phase／owner／rejectedHash／attempt／deadlineAt／nextAttemptAt／generation／lastError，無明文 token）。看到外部 active campaign 時，代理不再另開等待 worker，直接回 503 短接；成功／失敗／terminal 都寫回共享狀態。背景 watchdog 與排程尊重 `nextAttemptAt`，排程遇到他人 campaign 會以 0 結束而非假失敗。
- 可見登入接管：`scripts/um-visible-login.py` 等待登入鎖前會寫 `renew-watchdog.takeover`。`_campaign_renewal` 與 `auto_login(..., should_stop=login_takeover_requested)` 的輪詢看到這個 marker 就讓出；共享狀態記 `manual_takeover` 並保留 240 秒冷卻，讓 helper 可以立刻拿鎖開可見視窗。超過 10 分鐘的舊 marker 會被忽略。
- HTTP 429 與 5xx 回傳上游的 `Retry-After`／`retry-after-ms`；403 直接視為權限拒絕，不在請求路徑同步 probe。未送出的 502 帶 `[um_request_not_dispatched]`、送出後才中斷的 502 帶 `[um_request_outcome_unknown]`，讓 DSH 只重放前者。
- `/diagnostics` 的 `session` 多了 `phase`、`owner`、`attempt`、`deadlineAt`、`nextAttemptAt`、`generation`、`lastError`、`retryAfterSeconds`；`renewing` 會讀共享狀態並確認跨进程 OS lock 確實被持有。
- `UM_UPSTREAM_BASE` 可覆寫 gateway（預設 `https://chat.genai.um.edu.mo`）；黑箱測試用本機 HTTP gateway 跑真實代理子程序，驗證 401 → 快速 503 → 背景登入 → 200。
- 已同步本機家目錄較新的代理版本：`/diagnostics` proxy build／log 統計、快速 watchdog、殘留 Chrome 清理、`status`/`stop` 自動偵測 8787/8788 等；`resolveScript()` 只在腳本含復原協議時才優先採家目錄副本。

| 項目 | 值 |
| --- | --- |
| 大小 | 158813 bytes |
| 行數 | 4004 |
| sha256（前 16 碼） | `465ea47481414247` |
| 來源 | UM 校內發放（`chat.genai.um.edu.mo` 的課堂工具） |

**授權**：本檔案不是本專案所寫，著作權屬原發放單位（澳門大學）。放在這裡是為了讓外掛在乾淨的機器上能直接運作；若原發放單位要求移除，刪掉這個目錄即可，外掛會退回「家目錄必須自備腳本」的行為，並給出對應的錯誤訊息。
