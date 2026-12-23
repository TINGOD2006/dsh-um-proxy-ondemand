# dsh-um-proxy-ondemand

讓 UM GenAI 本機代理（`http://127.0.0.1:8788`）**只在你真的用到它的時候才活著**。

DSH 的 `um-genai` provider 指向這個代理；以前它靠一個「登入時啟動 ＋ 每 2 分鐘保活」
的排程工作常駐，即使整天沒用到該模型也一直佔著一個 Python 行程（以及它自己的
headless Chrome）。這個外掛把它改成 **按需喚醒 ＋ 閒置 15 分鐘自動關閉**。

## 最新行為（2026-12-17）：登入掉了就自動接回來，重試 3 秒 × 3 分鐘

- **DSH 端重試由 `llm-retry` 接手，代理不再包一層重試 POST。**
  `providerDefaults()` 寫入 `retryPolicy: { mode: normal, maxRetries: 60,
  retryableCodes: [UM_SESSION_RENEWING, UM_BACKEND_UNAVAILABLE, UM_UPSTREAM_UNREACHABLE],
  backoff: { initialDelayMs: 3000, maxDelayMs: 3000, jitterRatio: 0 } }`，即每個失敗的 step
  最多重試 60 次、每次固定等 3 秒，總等待約 180 秒。`: 60` 是「重試次數」，不含第一次請求。
- **只重放「尚未輸出任何可見內容」的失敗。** 已輸出任何文字／推理／工具參數的，
  不論 code 是什麼都標成不可重試的 `UM_REQUEST_OUTCOME_UNKNOWN`。但如果 POST 送出後、
  **輸出第一個可見 chunk 之前**上游就斷線（DSH 收到 `stream ended without finish_reason`
  或代理的 `[um_request_outcome_unknown]`），會改標成 `UM_UPSTREAM_UNREACHABLE` 讓 DSH
  3 秒後重送整個 step。2026-12-18 修正：之前把所有 `stream ended without finish_reason`
  都當成 outcome unknown，長 session（UM 在 55 秒後 `IncompleteRead(0 bytes)`）就因此直接中斷。
  泛用 `SERVER`、`TRANSPORT`、`TIMEOUT`、`AUTH`、`QUOTA` 不在白名單。HTTP 429
  （`RATE_LIMIT`）不自動重試，避免沒有 `Retry-After` 時每 3 秒重送 61 次的風暴。
- **401 後不再讓請求執行緒卡在登入。** 代理看到 UM token 被拒時，啟動**一個背景復原
  campaign**，HTTP 立即回 `503 um_session_renewing`（`Retry-After: 3`，body 含
  `[um_session_renewing]`）；DSH 每 3 秒重試，而背景 campaign 在約 180 秒窗口內：
  先無條件用 gateway 實測目前 token（處理「重登拿回同一個 JWT」）、第一次先試 silent capture
  （15 秒），需要時再跑背景 `auto_login`（每次上限 75 秒，失敗後等 3／6／10 秒再試）。
  campaign 全程持有 `renew-watchdog.lock`，和 Windows 排程看門狗跨进程單飛；等待 request
  只回 503，不送多餘的 401 到 UM，也不阻塞。只有整個 campaign 仍失敗才回
  `401 um_session_expired`，同一個 token 30 秒內不再重開；DSH 端停止重試，使用者可再送一次。
- **只寫入已驗證的 token。** `probe_um_token(fresh) is True` 才覆寫 `upstream-token`；
  gateway 不可達（`None`）不會被當成成功，也不會被當成永久拒絕。成功時更新
  `renew-watchdog.last-success` 並清除 `renew-watchdog.login-required`。403 直接視為權限拒絕，
  不在請求路徑同步 probe token。
- **共享復原狀態與可見登入入口。** 代理、排程看門狗與可見登入 helper 共用原子寫入的
  `renew-watchdog.state.json`（`phase / owner / rejectedHash / attempt / deadlineAt /
  nextAttemptAt / generation / lastError`；不含明文 token）。排程若遇到代理 campaign 正持有
  `renew-watchdog.lock`，記一筆「recovery campaign already active」並以 0 結束，不再產生
  `Last Result 1` 假警報；背景 watchdog 尊重共享 `nextAttemptAt`，請求路徑則仍可在自己的短冷卻後
  觸發新 campaign。設定頁新增「登入與自動復原」卡，顯示目前階段、處理者、嘗試次數、截止時間與
  最近錯誤，並有「立即開啟登入視窗」按鈕：`POST /relogin` 會啟動 `scripts/um-visible-login.py`，
  關閉隱藏桌面登入瀏覽器，再執行 `um_opencode_setup.py login --window`，讓你在真正可見的
  Chrome 完成 Duo／憑證。登入成功或失敗都會寫回共享狀態，設定頁接著自動更新，不用重啟 DSH。
- **背景復原進行中也可以接管。** 設定頁的登入按鈕不再因 `renewing` 而變灰（只有
  `owner: manual` 的可見登入正在跑時 `/relogin` 才回 409）。按下後 helper 先寫
  `renew-watchdog.takeover`；背景 campaign 的 `auto_login`／`_campaign_renewal` 輪詢到這個
  marker 就會 yield 登入鎖（共享狀態記 `manual_takeover`，保留 240 秒冷卻），helper 最多等
  30 秒拿鎖，接手後立刻開可見登入視窗。所以「卡住」時可以直接在設定頁叫它讓位，不必等
  180 秒的 background 視窗跑完。
- **排程看門狗正在登入時也可被接管中斷。** `um-renew.py` 的 `login_process` 會用 watcher
  每 0.25 秒檢查 takeover marker；一見到就 kill 登入子程序並拋 `LoginCancelled`，不寫
  失敗退避或 `login-required`。`um-visible-login.py` 接手後照原先流程開可見視窗。
  可見登入進度另寫 `renew-watchdog.visible-login.json`（waiting／running／succeeded／
  failed）；`/status` 新增 `relogin` 欄位，復原卡會顯示「已排隊接管」「可見登入已開啟」
  或具體失敗（例如 `lock_timeout`）。
- **Duo「記住此裝置」到期提醒。** 成功登入後（排程續期成功也一樣）`scripts/um_duo_trust.py`
  唯讀 private profile 的 Chrome cookie DB，取 `browsertrust|…` cookie 的到期時間，寫入
  `renew-watchdog.duo-trust.json`（只有到期時間與讀取時間，沒有 cookie 值）。`/status` 新增
  `duoTrust: { available, expiresAt, readAt }`，設定頁復原卡的「Duo 記住此裝置」欄顯示
  「有效至 …（剩 N 天）」；剩不到 3 天或已過期時會出現提醒，要你按「立即開啟登入視窗」
  重新登入以延長。這個 cookie 讀不到時不會抹掉上次的紀錄。
- **睡醒後的暫時性埠探測失敗會重試。** `ensure_proxy` 檢查 8788 是否已被佔用時，若
  `socket.create_connection` 回的不是 `ConnectionRefusedError`（例如電腦睡眠喚醒那一瞬
  loopback stack 仍未回應），現在會再試 3 次（0.4／0.8 秒退避），並把實際的
  `OSError` 類型寫進 log；以前 14:14 一覺醒來出現
  `cannot establish whether port 8788 is free; deferring startup` 之後就不開代理，要等
  DSH 重啟才回來。
- **長任務逾時放寬。** `streamIdleTimeoutMs: 1800000`（30 分鐘沒有下一個 chunk 才逾時；
  有持續輸出時每次收到 chunk 都重新計時）＋ `timeoutMs: 3600000`（避免 OpenAI SDK 預設
  10 分鐘先砍掉等待 response headers 的長推理）；本機代理上游 socket 讀逾時為 2100 秒。
- **舊 provider 設定自動升級。** DSH 啟動後在背景呼叫 `upgradeProviderSettings()`：只把
  本外掛舊版留下的 `maxRetries: 2` / 無 backoff 政策、缺少的 `X-UM-Retry-Owner`、
  `streamIdleTimeoutMs`、`timeoutMs` 補成新預設；使用者自訂 policy、自訂 headers、自訂
  baseURL、自訂逾時一律保留。設定頁的 provider 卡會顯示目前重試政策、估算窗口、兩個逾時與
  升級警示。
- **自動執行與自修復。** `alwaysOn` 時宿主啟動會喚醒代理，且插件每 30 秒在行程內檢查
  `/health`，代理掛掉時補位（`stats.watchdogRestarts`）。Windows 上 bundle 預設
  `manageSchedules: true`，DSH 啟動會在背景確保兩個目前使用者（InteractiveToken、
  LeastPrivilege、密碼不入庫）的排程：`\UMGenAIProxy-Renew` 每 5 分鐘（執行期限 15 分鐘）、
  `\UMGenAIProxy-Models` 每 30 分鐘（期限 5 分鐘），都設 `IgnoreNew`、`StartWhenAvailable`、
  電池可跑、不喚醒。只在 `RegistrationInfo.Description` 有
  `dsh-um-proxy-ondemand:managed:v1` 才更新／刪除；同名但無 marker 的排程只會回報衝突，不會
  被覆寫。設定頁的「背景排程」卡可看快取狀態、按「建立／修復排程」或「移除外掛建立的排程」。
  非 Windows 會回報 `unsupported_platform`，不影響 DSH 行程內看門狗。
  若你之前照舊版 README 手動建立過同名 `UMGenAIProxy-Renew`／`UMGenAIProxy-Models`（沒有 marker），
  外掛會標成 `conflict_external` 而不動它；請先用工作排程器刪除舊的兩個 task，再按「建立／修復排程」。
- **腳本載入會檢查協議。** `resolveScript()` 仍偏好家目錄副本，但只有該副本含新復原協議
  （`CAMPAIGN_BUDGET_SECONDS`、`request_token_renewal`、`renewal_pending_for`、
  `[um_request_not_dispatched]`、`def login_takeover_requested`）才使用；家目錄是舊版而 vendor 有新版時會改用 vendor，
  避免「新 DSH policy + 舊代理」導致 503 完全不重試。使用者更新且含協議的家目錄副本仍優先。
  Python 端 `scripts/um_setup_script.py` 鏡像同一組 markers：`um-renew.py` 與
  `um-visible-login.py` 在家目錄腳本缺失／太舊時也會改用 vendor，不再直接報 missing。
- **實測與限制。** 隔離測試全部通過（Python 161、settings 59、client bundle 2、plugin stability 15、
  schedules 18、proxy stability 14、always-on 9；包含真實代理子程序＋假 gateway 的黑箱復原測試，
  見下方測試表）；Windows Task Scheduler 的兩個 owned 排程已在
  本機以目前使用者實際建立，第二次 ensure 回 `noop`，排程也確實被觸發（Renew／Models 的 log 有寫入）。
  2026-12-17 06:46 曾用可見登入視窗成功續期（token 有效至 15:45）；如果 Duo 要求核准，仍必須
  由使用者在手機完成（或臨時改用可見 `refresh`）。低完整性自動化環境無法操作 Task Scheduler，
  但一般桌面 session 可以。

## 安裝

### 前置條件

| 需要 | 說明 |
| --- | --- |
| **UM 帳號** | 本外掛服務的是澳門大學的 GenAI 校園 gateway（`https://chat.genai.um.edu.mo`）。沒有 UM 帳號就沒有東西可以代理。 |
| **`um_opencode_setup.py`** | 代理本體（OpenAI 相容的本機服務），UM 校內發放的單檔工具。**外掛自帶一份已同步修正的 [`vendor/um_opencode_setup.py`](vendor/um_opencode_setup.py)**；`~/.um-opencode/` 那份若含新復原協議就優先，舊版或缺檔則退回 vendor 副本。**兩邊都沒有才會失敗**。 |
| **Node.js 22 以上** | 宿主本身的需求；跑本 repo 的測試要 24（用到實驗性的 module mock）。 |
| **Python 3.10 以上** | 建議 3.12。Windows 安裝時勾 **Add python.exe to PATH**，或稍後在設定頁直接填絕對路徑。 |

> 外掛管理 UM GenAI 本機代理的啟停。代理本體源自 UM 發放的 `um_opencode_setup.py`，隨附的備用版本包含串流與連線修正（見 [`vendor/`](vendor/)）。

### 安裝指令

```powershell
dsh plugin --profile desktop add dsh-um-proxy-ondemand
```

這是首選：從 npm registry 抓發佈快照（`latest` 標籤，目前是 1.6.x），不必讓 pnpm 從 git 建置，也吃得到 registry 的快取。

想跟 `main` 最新 commit（例如還沒發版的修正）就改用 git 來源：

```powershell
dsh plugin --profile desktop add github:TINGOD2006/dsh-um-proxy-ondemand
```

兩者差別只在版本來源：npm 版是發佈當下的快照，`github:` 版跟著 `main` 走、每次裝都是當下最新的 commit。功能上沒有其他差異，`vendor/um_opencode_setup.py` 兩邊都有。

`dsh plugin` 會把參數原樣轉給 profile 目錄裡的 pnpm，裝好後 `dsh.profile.bundles` 會自動補上這一項。
裝完重新啟動 DSH（新增設定分頁需要重啟一次，之後改設定不用）。

兩個常見的卡點：

- **要用桌面版內建的 `dsh`。** 桌面版的 profile 由 Electron 獨佔，npm 全域那份會直接拒絕：
  `error: profile "desktop" is managed exclusively by the Electron application`。
  確認 `Get-Command dsh` 第一個是 `...\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`。
- **檔案被佔用導致換不上**（DSH 正開著、pnpm 拿不到檔案鎖）。完全退出 DSH，然後在 profile 目錄手動裝：

  ```powershell
  cd $env:USERPROFILE\.dsh\profiles\desktop
  pnpm add dsh-um-proxy-ondemand --config.minimum-release-age=0
  ```

  再啟動 DSH。

### 第一次設定

外掛啟動時會自己推導預設值，多數情況不必填任何東西：

- **家目錄**：`UM_OPENCODE_HOME` 有設就用它，否則 `~/.um-opencode`。
- **Python**：`UM_PYTHON` → `%LOCALAPPDATA%\Programs\Python\Python3*`（取版本最高）→ `C:\Python3*` → `PATH` 上的 `pythonw.exe`。
- **代理腳本**：`~/.um-opencode/um_opencode_setup.py` 優先，沒有才用外掛自帶的 `vendor/um_opencode_setup.py`（`lib/paths.js` 的 `resolveScript()`）。
- **日誌／狀態檔**：都在家目錄下，狀態檔帶埠號（`ondemand-8788.state.json`）。腳本自己的資料（token、`credentials.dat`、`proxy.log`）一律寫在家目錄，不會寫進外掛目錄。

要覆寫就到 **DSH 設定 → 外掛 → 「UM 代理」** 分頁，那裡有狀態列、一般設定（埠號、常駐模式、閒置分鐘、啟動逾時、Python 路徑、腳本路徑、日誌、狀態檔）、UM 帳號（寫入 `um_opencode_setup.py set-credentials`，密碼不經過命令列）、代理金鑰（`UM_GENAI_API_KEY`）。

同樣的值也可以直接寫進 profile 的 `cordis.patch.yml`：

```yaml
- insert:
    - id: dsh-um-proxy-ondemand
      name: dsh-um-proxy-ondemand
      config:
        port: 8788
        alwaysOn: true
        # python: 'C:\Users\you\AppData\Local\Programs\Python\Python312\pythonw.exe'
        # script: 'C:\Users\you\.um-opencode\um_opencode_setup.py'
```

### 模型選單（`um-genai` provider）

外掛**不註冊 provider** —— 它只負責那個代理行程的生死。DSH 模型選單裡的那些 UM 模型，來自內建的 `@deepseek-ai/dsh-llm-pi-ai` 底下的一段 `providers.um-genai` 設定，而那段設定寫在 profile 的 `cordis.patch.yml`，新裝的機器上本來沒有，所以選單會是空的。

補的方法有兩種：

1. **設定頁按鈕（建議）**：DSH 設定 → 外掛 →「UM 代理」→「模型選單」→ **建立 um-genai provider**。外掛先喚醒代理、讀取並驗證模型清單，再用一次 `configEditor` 編輯寫入完整 provider。狀態頁會比對 DSH 已載入的模型與設定。
2. **手動**：把下面這段貼進 profile 的 `cordis.patch.yml`，再跑 `python -B scripts/um-models-sync.py --apply` 補模型清單。

```yaml
- insert:
    - id: llm-pi-ai
      name: "@deepseek-ai/dsh-llm-pi-ai"
      config:
        providers:
          um-genai:
            displayName: UM GenAI (local proxy)
            apiKeyEnv: UM_GENAI_API_KEY
            api: openai-completions
            baseURL: http://127.0.0.1:8788/v1
            models: []
```

`models: []` 只是佔位，`um-models-sync.py --apply` 會把它換成真正的清單（並留下 `.bak-models-<時間>` 備份）。跑完要重啟 DSH，選單才會重讀。

已有 provider 時會更新模型清單，並保留自訂顯示名稱、網址、重試政策及個別模型的額外設定。

若模型清單無法取得，設定頁會回報原因，並保留原有設定。

### 環境變數

| 變數 | 預設 | 作用 |
| --- | --- | --- |
| `UM_OPENCODE_HOME` | `~/.um-opencode` | 代理腳本、日誌、狀態檔、續期看門狗紀錄的家目錄。JS 與 Python 兩邊共用同一條規則。 |
| `UM_PYTHON` | 自動偵測 | 明確指定 Python 解譯器；設了就跳過偵測。 |
| `UM_UPSTREAM_BASE` | `https://chat.genai.um.edu.mo` | 上游 gateway。換校區或測試環境才需要改。 |
| `UM_HIDDEN_LOGIN` | `1` | 設 `0` 可跳過 Windows 私有桌面，改用 headless Chromium 在背景登入。 |
| `UM_TEST_PYTHON` | — | 只影響測試，不影響正式代理。 |

### 驗證裝好了

```powershell
# 代理本身（要先被喚醒過一次；alwaysOn: true 的話 DSH 一開就有）
curl.exe http://127.0.0.1:8788/health
# {"status":"ok","service":"um-opencode-proxy"}

# 外掛自己（把埠換成你 DSH 的 GUI 埠）
curl.exe http://127.0.0.1:<GUI埠>/um-proxy-ondemand/api/status
```

> 用 `curl.exe` 而不是 `curl`：Windows PowerShell 5.1 把 `curl` 別名成 `Invoke-WebRequest`，
> 參數與輸出都不是 curl 的樣子。

設定頁的「狀態」區塊看得到同樣的資訊：`running`、`pid`、`alwaysOn`、`idleTimerArmed`、請求數與喚醒數。`/api/status` 另外回報 `host.script: { path, exists }`——`path` 是**實際會跑的那一份**（家目錄或 `vendor/`），所以正常安裝下 `exists` 是 `true`；`false` 代表兩邊都找不到腳本，設定頁會同時顯示紅字警告。實際用法是回 DSH 選一個 `um-genai` 的模型送一句話——第一次會冷啟動（幾秒），之後走熱路徑。

### 常見錯誤

| 症狀 | 原因 | 處理 |
| --- | --- | --- |
| 設定頁顯示「找不到腳本」 | `~/.um-opencode/um_opencode_setup.py` 不存在，**而且**外掛自帶的 `vendor/um_opencode_setup.py` 也不在（例如只裝了 `lib/`、或有人刪掉了 `vendor/`） | 通常不必處理——自帶副本會接手。真的兩邊都沒有時：重裝外掛補回 `vendor/`，或把 `UM_OPENCODE_HOME` / 設定頁的「腳本路徑」指到正確位置 |
| 喚醒失敗，錯誤訊息是 `proxy script not found: <路徑> — this file is not part of the plugin` | 家目錄與 `vendor/` 都沒有代理腳本，所以連 spawn 都沒發生。正常安裝下不該出現 | 這句是外掛自己給的（不是 Python 的 `can't open file`）。重裝外掛取回 `vendor/` 副本，或把腳本放到那個路徑、設 `UM_OPENCODE_HOME`。狀態端點會回報 `host.script: { path, exists: false }`，設定頁狀態區塊同時顯示紅字警告 |
| 冷啟動失敗，日誌有 `ENOENT` | Python 路徑不對 | 在設定頁填 `pythonw.exe` 的絕對路徑，或設 `UM_PYTHON` |
| 回 401 | 上游 UM 登入 token 過期（不是 API key 錯） | 新版會先自動在背景復原並讓 DSH 每 3 秒重試約 3 分鐘；若仍失敗可跑 `scripts\um-recover.ps1 -Fix` 或手機核准 Duo。詳見〈反代 401〉與最上面的最新行為 |
| 埠被佔用 | 8788 上已經有別的行程在聽 | 設定頁改 `port`，或先找出佔用者；外掛不會殺不屬於自己的行程 |
| 回 502／503／504 | UM 自己的模型後端連不上（503 的 body 是 Envoy 的 `upstream connect error`），不是本地設定錯 | DSH 聊天請求由 DSH 對 `503 no healthy upstream` 與本地未送出 502 以 3 秒 × 最多 3 分鐘重試；其他客戶端由代理重試 1／3／6 秒。仍失敗就是 UM 還沒恢復。詳見〈上游 5xx〉 |
| 設定頁整頁空白 | 分頁沒註冊成功（少見） | 重啟 DSH；仍空白就查 `~/.dsh/profiles/desktop` 的 log |

### 移除

```powershell
dsh plugin --profile desktop remove dsh-um-proxy-ondemand
```

移除只拿掉外掛本身。已經在跑的代理行程不會被帶走（`alwaysOn: true` 的設計就是不讓 DSH 的生命週期管它），
要一起收掉就 `python "$env:USERPROFILE\.um-opencode\um_opencode_setup.py" stop`。由外掛自動建立的兩個排程
可在設定頁「背景排程」卡按「移除外掛建立的排程」，或手動
`schtasks /Delete /TN "\UMGenAIProxy-Renew" /F` 與 `schtasks /Delete /TN "\UMGenAIProxy-Models" /F`。
（只會刪除外掛自己建立、帶 marker 的排程。）

## 它怎麼運作

```
你在 DSH 選了 UM GenAI 的模型送出訊息
        │
        ▼
llm/stream 瀑布事件（options.provider === 'um-genai'）
        │
        ├─ 不是 um-genai → return next()，完全不碰代理
        │
        └─ 是 um-genai   → 先 ensureProxy()（冷啟動並等 /health 通過）
                          再把 next() 的串流原封不動 yield* 出去
        │
        ▼
閒置 15 分鐘（沒有新請求）→ stopProxy() 關掉代理
DSH 關閉 → 順手關掉代理（不留孤兒行程）
```

關鍵設計取捨：

| 決定 | 為什麼 |
| --- | --- |
| 掛 `llm/stream` 瀑布事件 | `options.provider` 是唯一能精準判斷「這次要用哪個 provider」的時點；hooks 橋接只看得到會話/提示詞，無法區分模型。 |
| 回傳 async generator，在裡面才 `await ensureProxy()` | 瀑布事件必須回傳 `AsyncIterable<StreamChunk>`。把監聽器寫成 async 函式會回傳 Promise，是否被上游 await 屬 DSH 內部實作，不該賭。 |
| 依 `options.provider` 而非 model id 判斷 | provider 名稱穩定；模型清單會變（`DeepSeek-V4.1-Flash`、`Qwen3.5-397B-A17B`…）。 |
| `/health` 要求 HTTP 200 且 `service` 相符 | 健康探測有獨立的總逾時、64 KiB 上限，503／截斷／異常 JSON 都不算健康。終止行程另核對命令列，不能只信 service 標籤。 |
| 用自己的 state 檔，不用 `proxy.pid` | `proxy.pid` 是 8787 的 `um_windows.py ensure` 在用的單一檔案，共用會互相覆蓋。 |
| 停止時檢查所有監聽者，只終止確認屬於此代理者 | 每個 PID 都須符合 Python 路徑、完整腳本路徑、`serve` 與埠號；外來服務會保留並回報停止未完成。 |
| 不以 `state.pid` 作為終止依據 | Windows 會回收 PID。netstat 或 CIM 無法確認時會回報失敗，不退回舊狀態檔猜測。 |
| 冷啟動時 `detached + windowsHide`，對象是 `pythonw.exe` | GUI 子系統 ＋ `DETACHED_PROCESS` ⇒ 不產生任何主控台視窗（已實測，見下）。 |
| 家目錄那份腳本優先（但需含復原協議），`vendor/` 是後備 | 使用者可能自己更新過那份工具；但舊版家目錄腳本只會回 5 秒 Retry-After，與新 DSH 3 秒政策衝突，所以 `resolveScript()` 只在偵測到協議 markers 時選家目錄，否則安全退回 vendor。 |
| spawn 前先檢查代理腳本存在 | 家目錄與 `vendor/` 都沒有時（例如只裝了 `lib/`、或有人刪掉 `vendor/`），自己先報 `proxy script not found: <路徑>` 比讓使用者去讀 Python 的 `can't open file` 或一句 `did not become healthy` 有用得多。 |

## 效率：熱路徑與喚醒延遲

原本的版本每個請求都會做一次 `/health`（正確但也最貴的地方在**冷喚醒**與**同步 netstat**）。
以下是實測後的優化，數字都是本機量到的（Python 3.14 已快取、代理在 143ms 內可服務）：

| 項目 | 舊版 | 現在 | 說明 |
| --- | --- | --- | --- |
| 冷喚醒（spawn → 可服務） | 281–344 ms | **177 ms** | 輪詢排程由固定 250ms 改成 20→250ms 前密後疏，且 spawn 後先立刻探一次。 |
| 並行冷啟動 | 每個請求各 spawn 一次（實測 2 個 python，1 個 bind 失敗退出） | **只 spawn 1 次** | 同埠 `singleFlight()`：進行中的喚醒共用同一個 promise。 |
| 熱路徑（代理已活著） | 1 次 health ＋ 同步 `netstat`（~31ms，卡 event loop）＋ 每請求同步寫 state | **1 次 health；自啟代理可沿用存活的子行程 handle** | `healthDetail()` 分辨 `ECONNREFUSED`＝真的沒人聽 ⇒ 直接 spawn，省掉 netstat；只有「有回應但不是我們的代理」才去查誰佔著埠。 |
| 狀態檔寫入 | 每請求同步寫一次 | 記憶體最新，磁碟最多每 15s | 喚醒、停止、DSH 關閉時 `flushState()` 立刻落盤。 |

其餘刻意**不做**的取捨：`/health` 用 keep-alive agent 實測沒有增益（0.25 對 0.25ms）；
health 快取（例如 2 秒內跳過）能再省 0.3ms，但代理若剛好死掉會讓請求直接失敗而不是自動冷啟動，不值得。

另外，`python` 的直譯器啟動就佔了冷喚醒的大半——那是代理本身的成本，外掛只能把「其實已經好了卻還在等」的空窗拿掉。

模組邊界與各檔案「擁有什麼決定」見 [`docs/architecture.md`](docs/architecture.md)；
「是否用 Rust 重寫」的量測、成本與建議見 [`docs/rust-rewrite.md`](docs/rust-rewrite.md)
（2026-12-17：本機實測代理 SSE 額外開銷約 2.54 µs／event，常駐 44 MB WS）。

## 檔案

| 檔案 | 作用 |
| --- | --- |
| `package.json` | DSH bundle 契約（`type: module`、`exports`、`dsh.bundle.patch`）與 `files`（含 `vendor/`）。 |
| `.gitattributes` | 讓 `vendor/um_opencode_setup.py` 以 LF 存放，這樣它的 sha256 才對得上 `vendor/README.md` 記的值。 |
| `cordis.patch.yml` | 插入條目與「每台機器都一樣」的設定（`port: 8788`、`alwaysOn: true`）。個人路徑不要寫在這裡。 |
| `lib/paths.js` | 可移植的預設值：`homeDir` / `scriptPath` / `bundledScriptPath` / `resolveScript` / `logPath` / `statePath` / `detectPython` / `defaultsOf`。從 `UM_OPENCODE_HOME`、`UM_PYTHON`、`%LOCALAPPDATA%`、`PATH` 推導，不寫死任何一台機器的路徑。 |
| `lib/proxy.js` | 代理生命週期：`healthDetail` / `health` / `ensureProxy`（single-flight） / `stopProxy` / `listeningPids`、狀態檔節流。不依賴 cordis。 |
| `lib/process.js` | 找 listener／找代理行程／安全終止：只殺認得出是自己那支腳本的行程。 |
| `lib/index.js` | 事件接線（`llm/stream`）、閒置計時器、唯讀狀態端點、啟動清理與關閉清理。 |
| `lib/plugin-log.js` | 把外掛的 `warn()` 落地到 `~/.um-opencode/plugin.log`（本地時間戳），任何寫入失敗都吞掉——記錄不能影響請求。 |
| `lib/usage.js` | 用量帳本：`pickTokens`（兼容三種 usage 欄位寫法）、`recordRequest`（總數／模型／日期三份彙總）、節流落盤的 `createUsageStore`、給設定頁的 `summarise`。 |
| `lib/settings-api.js` | 設定頁的後端：`/um-proxy-ondemand/api` 底下的 `/status`、`/settings`、`/account`、`/api-key`、`/provider`，含憑證寫入（走 stdin，不經過命令列）、金鑰儲存，以及寫入 `um-genai` provider 後跑模型同步。 |
| `lib/status-readers.js` | 設定頁的唯讀狀態讀取器（`tokenInfo`／`readLogHealth`／`readDuoTrust`／`collectUsage`）：只讀檔、不碰 ctx、不 spawn；`settings-api.js` 再匯出以保持相容。 |
| `lib/retry-policy.js` | DSH provider 的唯一政策來源：3 秒 × 60 次、安全重試白名單、30 分鐘串流閒置、60 分鐘請求逾時、舊政策遷移判定。 |
| `lib/schedules.js` + `scripts/um-scheduled-tasks.ps1` | Windows 兩個背景排程的建立／修復／移除／狀態：ownership marker、single-flight、只維護 owned task、原子狀態檔。 |
| `lib/client.js` | 設定頁的前端 bundle（手寫的模組載入器格式，只依賴 `react`，沒有建置步驟）。 |
| `test/client_bundle.test.mjs` | 設定頁 bundle 的載入契約 smoke test（不渲染）：loader id、只 require `react`、`apply` 會註冊 `settings.section` 與 label。 |
| `docs/architecture.md`、`docs/rust-rewrite.md` | 模組職責／共享狀態邊界，以及 Rust 重寫的效率量測與成本評估。 |
| `test/ondemand_check.mjs` | 生命週期：冷啟動、沿用、停止、冪等、重複監聽。 |
| `test/plugin_wiring.mjs` | 用 mock ctx 跑真的 `apply()`：非目標 provider 零成本放行、目標 provider 喚醒並轉送串流。 |
| `test/idle_timeout.mjs` | 閒置自動關閉（用 `idleSeconds: 3` 壓縮週期）。 |
| `test/coldstart.mjs` | 冷啟動計時，供無視窗驗證使用。 |
| `test/efficiency_unit.mjs` | 純單元測試（不寫檔、不起代理）：single-flight、輪詢排程、狀態檔節流、`healthDetail` 判定。 |
| `test/paths_unit.mjs` | 純單元測試：家目錄與四個路徑的推導、Python 偵測順序、`defaultsOf` 不含作者機器的路徑、`resolveScript` 的「家目錄優先、`vendor/` 後備」順序。 |
| `vendor/um_opencode_setup.py` | UM 校內發放的單檔工具（安裝器＋本機代理＋診斷），附上本專案的連線修正，供家目錄沒有腳本時使用。著作權屬原發放單位。 |
| `vendor/README.md` | 副本的來源、載入順序、雜湊與授權說明。 |
| `scripts/um-recover.ps1` | 反代自救腳本：診斷 401（上游 UM token 過期 vs `local-api-key` 不對），可 `-Fix` 自動重新登入。 |
| `scripts/um-renew.py` | 續期看門狗（獨立於代理）：每 5 分鐘檢查 JWT `exp`、**距上次成功續期的時間**和 gateway 是否真的接受 token，需要時自動跑 `login`、清掉殘留的登入 Chrome、先把登入瀏覽器放到隱藏桌面，並在續期後實測新 token。 |
| `scripts/um_recovery_state.py` | 共享復原狀態 `renew-watchdog.state.json` 的唯一腳本端實作：原子寫入、sanitize、`begin_campaign`／`mark_success`／`mark_failure` 與 `nextAttemptAt` 計算；vendor 端內嵌同一協議。 |
| `scripts/um_setup_script.py` | Python 版的 `resolveScript()`：家目錄 `um_opencode_setup.py` 有完整協議 markers 才用，否則退回 `vendor/`；`um-renew.py` 與 `um-visible-login.py` 共用。 |
| `scripts/um-visible-login.py` | 由設定頁 `/relogin` 啟動的可見登入 helper：取得同一把 OS 鎖（背景持有時先寫 `renew-watchdog.takeover` 請它讓出，最多等 30 秒）、關閉隱藏登入 Chrome、以 `login --window` 開可見視窗，成功／失敗後寫回共享狀態與 token。 |
| `scripts/um_duo_trust.py` | 唯讀登入 profile 的 Chrome cookie DB，取 Duo `browsertrust|…` cookie 的到期時間並寫 `renew-watchdog.duo-trust.json`（只含到期與讀取時間，沒有 cookie 值）；供設定頁的 Duo 到期提醒使用。 |
| `scripts/um_hidden_window.py` | 把登入用的 Chrome 開在私有的 Win32 桌面上（使用者看不到，但渲染與 DevTools 照常），並把它的 debug 埠發佈到 `browser-debug-port`；可 `--status`／`--ensure`／`--close`／`--probe`。 |
| `scripts/um_logs.py` | 日誌輪替與健康判斷的唯一擁有者：8 MB 輪替、保留三份、數 24 小時內的續期失敗、寫 `log-health.json`；可 `--json`／`--clean`／`--check`。 |
| `scripts/um-usage.py` | 掃 `proxy.log` 與三份輪替備份，按日統計 `/v1/` 請求與失敗，寫 `um-log-usage.json`。 |

執行測試（前三支會實際啟停 8788 代理）：

```powershell
cd <本 repo 目錄>
node test/efficiency_unit.mjs   # 安全：不碰 8788
node test/ondemand_check.mjs
node test/plugin_wiring.mjs
node test/idle_timeout.mjs
```

> 前三支生命週期測試會 `taskkill` 掉 8788 上的代理。若正在用 UM GenAI 模型對話，先把 provider
> 切成別的（或等對話結束）再跑，否則那一輪請求會斷。

## 設定

`cordis.patch.yml`：

```yaml
- insert:
    - id: dsh-um-proxy-ondemand
      name: dsh-um-proxy-ondemand
      config:
        port: 8788
        alwaysOn: true
        manageSchedules: true
```

可用欄位：`port`、`alwaysOn`、`manageSchedules`、`idleMinutes`、`idleSeconds`（測試用短週期覆寫）、
`provider`（預設比對 `um-genai`）、`python`、`script`、`logFile`、`stateFile`、`startupTimeoutMs`；
`watchIntervalMs`（內部選項，alwaysOn 行程內看門狗週期，預設 30000，低於 1000 會回預設）。
`manageSchedules` 在 bundle 預設為 `true`；直接以 mock 呼叫 `apply()` 的單元測試不帶它，因此不會碰真實 Task Scheduler。

### 常駐模式（`alwaysOn: true`，目前預設）

按需喚醒省資源，但代價是「DSH 重啟或關掉之後，8788 沒人聽」——使用者會遇到 401／連不上，
而且外掛自己的 token 看門狗也只在代理活著時才跑。要它長期有效就開常駐：

| 行為 | 按需（`idleMinutes: 15`） | 常駐（`alwaysOn: true`） |
| --- | --- | --- |
| 宿主啟動 | 等第一個 um-genai 請求才喚醒 | **立刻喚醒**（`ensureProxy`），DSH 一開就好 |
| 閒置 | 15 分鐘後關掉 | **不關**（`idleTimerArmed` 永遠 `false`） |
| 宿主關閉 | 把代理一起關掉 | **不關**，留下來繼續服務 |
| 代理真的掛掉 | 下次使用時才喚醒 | 行程內看門狗每 **30 秒**檢查 `/health` 並補位；DSH 關掉後由排程 `\UMGenAIProxy-Renew` 每 5 分鐘 `ensure_proxy()` |
| 補位延遲 | 下一次請求 | DSH 開著時 ≤30 秒；DSH 關著時 ≤5 分鐘（或排程的下一次觸發） |

`idleMinutes: 0` 也等於常駐（比較好記）。狀態端點會回報 `alwaysOn: true`，
`idleTimerArmed` 應為 `false`——如果還是 `true`，代表宿主跑的是舊版外掛，重啟 DSH 即可。

> 常駐模式不會阻止你手動 `stop`；但行程內看門狗（約 30 秒）或排程看門狗會再把它叫起來。
> 要暫時停用，先把排程 Disable：`schtasks /Change /TN "\UMGenAIProxy-Renew" /DISABLE`。
> 背景排程由設定頁「背景排程」卡管理：可立即建立／修復或移除外掛建立的排程；同名但非本外掛建立者不會被改動。


## 怎麼確認它在運作

唯讀狀態端點（DSH 開著時）。埠是 DSH 自己那個網頁埠，**每次啟動可能不同**（把下面 `14639`
換成你瀏覽器上 DSH 的埠即可）：

```powershell
Invoke-RestMethod http://127.0.0.1:14639/um-proxy-ondemand/state.json
```

會回報 `running`、`pid`、`inFlightRequests`、`inFlightWakes`、`wakeRetries`、`idleTimerArmed`、
`stats`（`requests`／`wakes`／`coldStarts`／`idleStops`／`wakeFailures`）與 `lastError`。

`wakeRetries` 是「冷啟動失敗後補救重試」的累計次數。外掛等代理變健康等到逾時時，會先確認是不是
「埠被 bind 住但 `/health` 不回應」的半死行程（實測 `pythonw` 出現過一次），有的話殺掉再試**一次**；
「埠被別人的服務佔著」或 python 路徑錯（ENOENT）則直接報錯、不重試。正常情況下這個數字應該一直是 `0`。

看日誌：DSH 的 host 記錄裡搜 `dsh-um-proxy-ondemand:`，會看到
`woke proxy (pid N) for provider um-genai` 與 `idle 15 min → proxy stopped (pid N)`。

## 反代 401：上游 UM 登入 token 過期

**症狀**：代理行程活著、`/health` 也 200，但每次對話請求都是 401；`~\.um-opencode\proxy.log` 反覆出現：

```text
UM token was rejected; trying a silent refresh...
automatic re-login failed (no stored credentials, a rejected password, or a two-factor prompt nobody approved).
could not open the UM login window automatically (no debug port answered). Run 'refresh' to log in by hand.
auto-login timed out.
```

**原因**：UM 的登入 JWT 只有 **9 小時**效期（`~\.um-opencode\upstream-token` 的 `exp`）。代理內建
`token_watchdog`，每 300 秒用私有 Chrome profile（`~\.um-opencode\browser-profile`）靜默續期；一旦那個
profile 被一個**沒有開 debug port** 的 Chrome 實例佔住，新開的 Chrome 只會把網址轉交給舊實例就退出，
`silent_token_capture` 永遠拿不到 debug port，於是續期一路失敗。
**這不是 DSH 的 API key 問題，也不是反代壞掉。**

**一鍵診斷／修復**（`scripts\um-recover.ps1`，Windows PowerShell 5.1 即可）：

```powershell
cd <本 repo 目錄>

# 只診斷，不動任何東西
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\um-recover.ps1

# 診斷，且判定「上游 token 失效」時自動重新登入（會開瀏覽器，Duo 可能要在手機按核准）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\um-recover.ps1 -Fix
```

它依序檢查 `/health` → `setup status`（上游是否接受 token）→ 帶 `local-api-key` 的 `/v1/models`，
所以能分清兩種 401：

| 檢查結果 | 意思 | 下一步 |
| --- | --- | --- |
| `status` 上游 healthy、`/v1/models` 401 | `local-api-key` 與代理不符 | 比對 `~\.um-opencode\local-api-key` 和 profile 的 `UM_GENAI_API_KEY`；重新登入沒用 |
| `status` 上游 401／非 healthy、`/v1/models` 401 | 真的是 UM 登入 token 過期 | 跑 `-Fix`，或手動 `login` |
| `/health` 沒回應 | 代理沒在跑（多半是閒置被關掉） | 在 DSH 用一次 um-genai 模型，或手動 `serve --port 8788` |

結束碼：`0` 可用／已修好、`2` 需要人工處理、`3` 代理沒在跑、`4` 環境錯誤。

- 登入成功後代理**不用重啟**，下一個請求就會拿到新 token（log 會出現 `token renewed on demand.`）。
- 手動等價指令：`python %USERPROFILE%\.um-opencode\um_opencode_setup.py login --timeout 170`
  （`login` 不吃 `--port`）。
- 若在 DSH 的受限沙箱裡跑，login 會死在 `os.chmod('%USERPROFILE%\.um-opencode')`
  → `PermissionError: [WinError 5]`；請在一般 PowerShell／cmd 視窗執行。
- 想根治：登入後把那個 UM 登入視窗留著（有 debug port 可重複用）或完全關掉再讓它靜默續期；
  最怕的是「活著但沒有 debug port」的殘留 Chrome。

## 上游 5xx：UM 自己的後端掛掉

UM 的 gateway 在自家模型後端連不上時，會回 **503**，body 是 Envoy 的
`upstream connect error ... transport failure reason: ...`；連線層失敗是 **502**，逾時是 **504**。
這三種都**不是**本地設定或 token 的問題，重登也沒有用。

代理的處理：

1. **DSH 聊天 POST**（帶 `X-UM-Retry-Owner: dsh`）只送一次上游，避免代理與 DSH 雙重重試。
   - `503 no healthy upstream` 會被 `dshFailure()` 改標成 `UM_BACKEND_UNAVAILABLE`，DSH 以 3 秒 × 60 次重試。
   - 代理在送出 POST 前就失敗的 502 會帶 `[um_request_not_dispatched]`，DSH 改標成
     `UM_UPSTREAM_UNREACHABLE` 並重試。送出後才失敗、但 DSH 尚未收到任何可見 chunk
     （`stream ended without finish_reason`／`[um_request_outcome_unknown]`）同樣重試；
     只有已輸出文字／推理／工具參數才標成 `UM_REQUEST_OUTCOME_UNKNOWN` 不重試。
2. **其他呼叫端**（`GET /v1/models`、curl、OpenCode 等）的 `upstream_with_retry()` 對 502／503／504
   最多重試 3 次（退避 1／3／6 秒）；POST 的傳輸例外只在 `UpstreamConnectError`（TCP/TLS 尚未送出）時重試，
   避免重送已受理的請求。`diagnostics?probe=1` 只發一次（`attempts=1`）。
3. 5xx 不再順便 probe 或重登。只有 401 才啟動背景 session 復原 campaign；429 的
   `Retry-After`／`retry-after-ms` 會原樣轉送給呼叫端，DSH 不會對 429 自動做 3 秒重試風暴。

`GET /v1/models` 與 `POST /v1/chat/completions` 都走 `upstream_with_session()`。收到 SSE chunk 即轉送；
回應開始後若上游中斷，只關閉該串流，不會把第二個 502 汙染進去。上游 5xx 錯誤不會觸發重登，
只有確認 token 被拒（401）才做背景復原，避免 UM 後端掛掉時產生登入風暴。

## token 到期自動續期（排程看門狗）

代理自己的 `token_watchdog` 只活在**代理行程裡**，而這個外掛是「按需」的：代理閒置關掉之後，
沒有人會發現 token 已經過期；等下一次請求喚醒代理，它才臨時去續期，常常已經來不及（請求先拿到 401）。

代理醒著的時候，`token_watchdog` 也不再是固定 300 秒：距到期還很久就維持 300 秒（閒著幾乎不花錢），
**剩不到 30 分鐘或已過期就改成每 60 秒探一次**，把「token 死了還在服務 401」的空窗從最多 5 分鐘壓到
1 分鐘內。可用 `UM_WATCHDOG_FAST_SECONDS`（預設 `60`）、`UM_WATCHDOG_FAST_WINDOW`（預設 `1800` 秒）
調整；純邏輯測試在 `um-opencode\test_watchdog_interval.py`（9/9）。

`scripts/um-renew.py` 就是補上這個洞的看門狗，**獨立於代理**，由 Windows 排程每 5 分鐘叫醒一次：

| 情況 | 行為 |
| --- | --- |
| **8788 沒人聽（DSH 關掉／重啟中／代理掛掉）** | **先把代理叫起來**（`ensure_proxy()`：`serve --port 8788`，最多等 30 秒），log `proxy was down; started it (pid ...)`；失敗也只記一行，不影響續期 |
| JWT 還有效、距到期 > 20 分鐘、**距上次成功續期未滿 25 分鐘**，**且 gateway 實測接受** | 讀一次 JWT ＋ 一次 `GET /api/models`，靜默 `exit 0`（實測 **315 ms**，不開任何視窗） |
| 距到期 ≤ 20 分鐘、已過期、**距上次成功續期超過 25 分鐘**、或 JWT 讀不到 | 執行 `python um_opencode_setup.py login --timeout 120`，把過程寫進 log |
| **JWT 沒到期但 gateway 回 401／403** | 一樣當作需要續期（見下節：JWT `exp` 不是有效性證明） |
| 續期後 gateway 仍拒絕新 token | 記成失敗（`token rejected by the gateway right after login`）並進入退避，不再假裝成功 |
| 私有 profile 被殘留 Chrome 佔住、開不出 debug port | 自動 `taskkill` 那個殘留視窗再開新的（`closing stale Chrome holding the private profile: pid ...`） |
| 需要登入（token 到期、或 gateway 拒收） | 先把登入瀏覽器開在**隱藏桌面**上（`um_hidden_window.py`），登入腳本直接接管那個瀏覽器：不彈窗。詳見「隱藏桌面登入」 |
| 背景登入需要人工處理（例如 Duo 或密碼變更） | DSH 狀態顯示需要登入。可在手機核准 Duo，或自行執行 `refresh`。 |
| 排程看門狗續期失敗 | 15 分鐘內不重試（避免每 5 分鐘都開一次登入窗），之後再試；請求端另外有 <180 秒的 campaign |
| 同時有另一個在看門狗在跑 | 用 `renew-watchdog.lock` 互斥；排程若看到共享狀態是 active campaign，記一筆 skip 並以 0 結束；代理的復原 campaign 全程持有同一把鎖，請求只快速回 503 |

### JWT `exp` 不是有效性證明（2026-10-25 事故）

2026-10-25 下午的「反代失效」不是 token 過期，而是**檔裡的 JWT 還宣稱有 4.7 小時，UM gateway 卻直接回 401**：
當天 13:07 續期成功、13:07 的 JWT `exp` 是 22:07，但 14:08 起每個請求都是 401（token payload 帶
`"mfa_verified":false`、`"session_stamp":null`）。舊版看門狗只看本地 `exp`，所以整個下午都沒有告警、沒有重試。

現在看門狗與健康檢查都改成**兩個獨立判定**：

- `/diagnostics` 的 `token.valid`、`um-renew.py --status`：只代表 JWT 還沒過期（樂觀）。
- **真的拿 token 打 `https://chat.genai.um.edu.mo/api/models`**：gateway 說 200 才算數。
  `um-renew.py --probe` 單獨跑這項；`um-health.py` 也新增一列 `gateway accepts token`。

另外，殘留的登入 Chrome 會鎖住 `~\.um-opencode\browser-profile`：Chrome 對同一個 `--user-data-dir` 只允許一個實例，
第二個行程只會把 URL 交棒給舊的然後退出，於是自動登入永遠等不到 debug port（log：`a Chrome window already owns
the private login profile and exposes no debug port`／`auto-login skipped: no login window with a debug port is open`）。
看門狗現在會在續期前自動清掉這種殘留視窗。

### 續期時鐘：按上次成功續期計時，不看 JWT `iat`

同一份 `browser-profile` 重新登入，gateway 會把**同一顆 session token** 發回來，`iat` 因此不會前進。
「簽發超過 25 分鐘就續期」這條規則一旦真的重登成功，`iat` 還停在幾小時前，條件永遠成立：看門狗每
5 分鐘重登一次（隱藏桌面下則是每 5 分鐘白跑一次登入）。

現在時鐘換成**上次續期真的成功**的時刻：`renew-watchdog.last-success`，只有 `attempt_login()` 被
gateway 確認之後才寫入；檔案不存在就回退到 token 檔本身的 mtime，所以舊機器升級上來也不會誤判。
`--status` 兩個時間都印出來：

```text
token state: valid until 2026-11-03 07:59:32 (539 min left)
issued at  : 2026-11-02 22:59:32 (0 min ago, not the renewal clock: a re-login hands back the same session token)
renewed at : 2026-11-02 22:58:08 (2 min ago)
renew when : expired, less than 20 min left, 25 min after the last renewal, or the gateway rejects it
login      : hidden desktop (UM_HIDDEN_LOGIN)
```

`needs_renewal(exp, now, renewed_at)` 的順序不變：`exp` 剩下不到 20 分鐘就續期，其餘看距上次成功
續期是否已滿 25 分鐘。gateway 探測仍是最終裁判：`exp` 說沒事、gateway 卻回 401／403 一樣續期。

### 隱藏桌面登入：續期不再彈窗

登入腳本原本每次都要在使用者螢幕上開一個 Chrome。Windows 上一個視窗可以建立在沒人看的桌面上：
`CreateDesktopW` 造一個私有桌面、`STARTUPINFO.lpDesktop` 讓子行程在那裡開視窗——視窗是真的
（Chrome 照常渲染、跑 JS、DevTools 照常在 localhost 接命令），只是永遠不出現在你的螢幕上。

`scripts/um_hidden_window.py` 只負責這一件事：把 Chrome 放到隱藏桌面，並把它的 debug 埠寫進
`~\.um-opencode\browser-debug-port`。登入腳本看到已經有可用的 debug 埠就直接接管那個瀏覽器
（`open_login_window()` 回 `None`、`auto_login()` 直接 attach），不會再開第二個視窗；代理自己的
401 補救路徑走的也是同一個埠，所以一樣不彈窗。

桌面句柄必須活到瀏覽器自己接手為止：`CreateProcessW` 只是把行程丟出去就返回，新行程還沒開啟那個
桌面，這時 `CloseDesktop` 會把桌面連底下正在啟動的 Chrome 一起拆掉，瀏覽器以 `0xC06D007E`
（`STATUS_DLL_NOT_FOUND` 形式的崩潰碼）當場結束、永遠不會發佈 debug 埠。外觀上就只是「Chrome
起不來」，但實際上是我們自己把它的桌面關掉了。所以 `ensure_hidden_chrome()` 把
`wait_for_devtools()` 包在 `try/finally` 裡，**確認瀏覽器起來之後才** `CloseDesktop`。

看門狗與 401 後的即時續期都在背景登入。若 UM 拒絕目前的 token，背景登入又無法完成，DSH 會顯示需要登入。**背景復原進行中也可以在設定頁按「接管並立即開啟登入視窗」**：它會叫背景嘗試讓出 OS 鎖，然後開可見 Chrome；可見登入成功後 token 會即時更新。

| 指令 | 作用 |
| --- | --- |
| `python -B scripts/um_hidden_window.py --status` | 隱藏瀏覽器還活著嗎（JSON：`ok`／`port`／`pid`／`browser`／`desktop`） |
| `python -B scripts/um_hidden_window.py --ensure` | 需要時啟動一個；已在跑就沿用（`reused: true`） |
| `python -B scripts/um_hidden_window.py --close` | 關掉它，清掉埠檔與 PID 檔 |
| `python -B scripts/um_hidden_window.py --probe` | 自我測試：開起來、確認 DevTools 有回應、再收乾淨 |

`UM_HIDDEN_LOGIN=0`（或 `false`／`no`／`off`）可改用 headless 登入。`--status` 會顯示 `hidden desktop` 或 `headless browser`。UM 要求的 Duo 核准仍由使用者完成。

檔案位置（都在 `%USERPROFILE%\.um-opencode\`）：`renew-watchdog.log`（每次判斷與結果）、
`renew-watchdog.lock`、`renew-watchdog.last-fail`、`renew-watchdog.last-success`（上次續期成功的時刻）、
`renew-watchdog.login-required`（上次確認需要登入的時刻）、`renew-watchdog.duo-trust.json`（Duo
記住此裝置的到期時間）、`renew-watchdog.takeover`（可見登入短暫請求讓出鎖的 marker）、
`hidden-window.pid`、`browser-debug-port`。

```powershell
# 只看狀態，不動任何東西
python -B scripts\um-renew.py --status

# 問 gateway 這個 token 還算不算數（exit 0 接受 / 2 被拒 / 3 連不上）
python -B scripts\um-renew.py --probe

# 立刻續期一次（不必等排程）
python -B scripts\um-renew.py --force
```

排程工作 `\UMGenAIProxy-Renew`（每 5 分鐘、只在目前使用者登入時執行）。`manageSchedules: true` 時由外掛在啟動背景建立／修復（僅 Windows、使用目前使用者 InteractiveToken、不存密碼）；設定頁「背景排程」卡可看狀態與手動修復，不會覆寫非本外掛建立的同名排程：

```powershell
schtasks /Query /TN "\UMGenAIProxy-Renew" /FO LIST /V    # 查看狀態
schtasks /Run   /TN "\UMGenAIProxy-Renew"                # 手動觸發一次
schtasks /Change /TN "\UMGenAIProxy-Renew" /DISABLE      # 不要自動續期時停用（外掛不會擅自重新啟用）
```

若要手動刪除（只刪外掛自己建立的）：設定頁「背景排程」→「移除外掛建立的排程」，或
`schtasks /Delete /TN "\UMGenAIProxy-Renew" /F`。如果刪掉了排程但 `manageSchedules` 仍是 `true`，
下次 DSH 啟動會再建立；要永久停用請把 `manageSchedules` 設為 `false`。

`login` 成功後代理**不用重啟**，下一個請求就會用新 token；Duo 若跳出核准，看門狗會自動點
「Send me a push」，但仍需要你在手機上按核准（30 天 browertrust 內不會再問）。這顆
`browsertrust` cookie 的到期時間會記在 `renew-watchdog.duo-trust.json`，設定頁的
「Duo 記住此裝置」欄會顯示有效至何時；剩不到 3 天或已過期時會在復原卡顯示提醒。

> 排程 action 用使用者設定的 Python（通常是 `pythonw.exe`，不閃窗）；`um-renew.py` 內部要用管線讀
> 登入輸出時會自動改用同目錄的 `python.exe`，所以不會遇到 `pythonw` 下 `sys.stdout is None`。
> `cfg.python` 若不是存在的絕對路徑，排程管理器會在設定頁的「背景排程」卡回報 `python_not_absolute`／
> `python_not_found`，不會猜測 PATH。

## 上游模型改名：自動同步

UM 上游偶爾會替模型 id 加上版本後綴（例如 2026-10-22：`DeepSeek-V4.1-Flash` → `DeepSeek-V4.1-Flash-1017`）。
**舊 id 不是「比較舊」而是直接不存在**——反代會回 `400`：

```text
POST /v1/chat/completions {"model":"DeepSeek-V4.1-Flash"}  →  HTTP 400
POST /v1/chat/completions {"model":"DeepSeek-V4.1-Flash-1017"} → HTTP 200
```

兩份設定會因此對不上：DSH profile 的 `um-genai: models` 清單（還有 subagent 的 `allowedModels`）
與 OpenCode 的 `~\.um-opencode\opencode.json`（`model`／`small_model`／`provider.um-genai.models`）。

`scripts\um-models-sync.py` 以**反代實際回報的 `GET /v1/models` 為準**，只改模型相關的行，
其他設定（baseURL、apiKeyEnv、其他 provider）原封不動，改之前先備份成 `<檔名>.bak-models-<時間>`：

```powershell
cd <本 repo 目錄>

npm run um:models          # 只看有沒有漂移（唯讀）
npm run um:models:apply    # 有漂移就改寫 profile 與 opencode.json
```

| 結束碼 | 意思 |
| --- | --- |
| `0` | 兩份設定都與上游一致；或 `--auto` 成功套用（背景排程把成功統一報 0） |
| `10` | 有漂移（唯讀模式，還沒改） |
| `20` | 手動 `--apply` 已改寫設定檔（`--auto` 改寫成功會回 `0`，避免 Task Scheduler 把 20 當失敗） |
| `2` | 反代沒在跑／`/v1/models` 拿不到（先讓代理醒來或跑 `um:recover`） |
| `3` | 認證失敗（`local-api-key` 不符） |
| `4` | 設定檔或註冊表有問題 |
| `5` | **核對失敗**（id 重複／上游沒有、名稱重複或空白、`maxTokens > contextWindow`、寫出的文字無法原樣 round-trip） |

排程用的 `--auto` 在代理睡著時會改為直連 UM gateway；若兩邊都拿不到目錄，會把
`um-models-sync.status.json` 寫成 `failed`、log 記一筆 `skipped:` 並回 `2`，讓 Task Scheduler
能反映這次沒有完成（設定頁會顯示最近一次失敗原因）。手動唯讀檢查同樣回 `2`。每次 `--apply`／`--auto`
都會原子更新 `um-models-sync.log` 旁的 `um-models-sync.status.json`（即使沒有漂移、不改設定也不寫 log）。

中繼資料的優先序是「**上游 gateway 說的算，其次才是本地註冊表**」：

| 欄位 | 來源順序 | 說明 |
| --- | --- | --- |
| `name` | gateway `name` → `um-models.json` 的 `display` → 由 id 推導 | gateway 只給與 id 相同的字串時視為沒有暱稱，改用註冊表的可讀名稱 |
| `contextWindow` | gateway `max_model_len` → 註冊表 `contextWindow` | `max_model_len` 才是真正可用的視窗（2026-10-22 實測：DeepSeek/GLM-5.3 是 1048576，Qwen 262144，gemma 180000） |
| `attachment`（圖片／檔案輸入） | gateway `info.meta.capabilities` 的 `vision`／`file_upload`／`file_context` → 註冊表 | 任何一個為真就寫 `attachment: true`（opencode.json）與 `input: [text, image]`（DSH profile） |
| `maxTokens`、`tool_call`、`temperature` | 只用註冊表 | 上游沒有這些欄位；`maxTokens` 會被夾到不超過 `contextWindow` |

`um-models.json` 的 key 是 `family`＝去掉結尾版本號的名稱（`DeepSeek-V4.1-Flash-1017` → `DeepSeek-V4.1-Flash`），
所以改名後仍能沿用同一筆策展資料（顯示名稱、輸出上限、tool_call）。

**上游推出全新的模型族**（不是改名，而是新 family）時，同步腳本會自動把它加進清單：名稱由 id 推導
（`Brand-New-Model-1234` → `Brand New Model (UM)`）、`contextWindow` 取上游 `max_model_len`、`maxTokens`
用預設值，並在 log 記一筆 `warning: ... no registry entry`；確認沒問題後再照既有格式補一個 family 進註冊表即可。

每次執行（含唯讀檢查）最後都會做一次**核對**，唯讀模式下會印出即將寫入的清單與來源統計：

```text
catalog: gateway: 7 models, 1 versioned id(s) (DeepSeek-V4.1-Flash-1017); names from {'registry': 7}; contextWindow from {'gateway': 7}
catalog:   DeepSeek-V4.1-Flash-1017 | DeepSeek V4.1 Flash (UM - coding agent) | ctx 1048576 | out 32768
...
verified: 7 models match the gateway (id, name, contextWindow, maxTokens)
```

核對項目：id 不重複且都存在於上游、名稱不重複且非空、`contextWindow > 0`、`maxTokens <= contextWindow`，
以及「把即將寫入的文字再丟回 rebuilder 必須原樣產出」（避免腳本自己改壞格式）。任一項失敗就回 `5`，
並且**不寫檔**（若已寫檔則備份仍留著，可直接還原）。

### 圖片輸入：「照片」開關為什麼是灰的

DSH 的 pi-ai 適配器把**手寫的模型條目一律當純文字**（`DEFAULT_INPUT = ['text']`），
即使端點支援視覺也一樣；附件會在送出前就被擋下、並在輸入框顯示「照片」不可用。
要打開它，模型條目必須自己宣告模態：

```yaml
models:
  - id: DeepSeek-V4.1-Flash-1017
    input: [text, image]
```

同步腳本已把這件事自動化：`info.meta.capabilities` 的 `vision`／`file_upload`／`file_context`
DSH 的 `input` 依閘道的 `vision` 旗標和已驗證的模型家族覆寫產生。檔案上傳與檔案上下文旗標供附件使用。GPT-OSS 120B 固定使用文字輸入。

上游是真的吃圖（2026-10-22 實測）：對 `DeepSeek-V4.1-Flash-1017` 送 1×1 PNG 的 `image_url`，
回 `HTTP 200`、`usage.prompt_tokens_details.multimodal_tokens.image = 184`（上游確實處理了圖片）、內容 `Salmon`。

改完同樣要**重啟 DSH host**，composer 的「照片」開關才會亮起來。

排程工作 `\UMGenAIProxy-Models` 每 30 分鐘跑一次 `--auto`（沒有漂移時不改設定、不寫 log，但會更新
`um-models-sync.status.json`；有漂移就自動改寫、記一筆並以 0 結束）。由外掛的 `manageSchedules` 自動建立／修復。
要注意的是：**改完設定要重啟 DSH host**，模型選單才會換成新 id
（OpenCode 則是下次啟動讀設定）。

```powershell
schtasks /Query /TN "\UMGenAIProxy-Models" /FO LIST /V    # Last Result: 0
schtasks /Run   /TN "\UMGenAIProxy-Models"                # 手動跑一次
schtasks /Change /TN "\UMGenAIProxy-Models" /DISABLE      # 停止自動同步
```

### 一鍵健康檢查：`npm run um:health`

新增 `scripts/um-health.py`，一次把「代理活著嗎、token 還剩多久、上游通不通、log 有沒有異常、
兩個排程在不在」全部檢查完：

```powershell
npm run um:health                 # 人看的表格；結束碼 0=全部正常、1=有警告、2=有失敗
npm run um:health -- --json       # 給其他腳本吃的 JSON
npm run um:health -- --no-tasks   # 跳過排程查詢（沒有 schtasks 權限時）
```

檢查項目：`/health`、帶 key 的 `/v1/models`、`/diagnostics`（代理自己的計數器與 log 統計）、
上游 token 剩餘時間（`/diagnostics` 不可用時直接解 JWT `exp`）、**`gateway accepts token`（直接拿 token 打
`https://chat.genai.um.edu.mo/api/models`，401 就判 FAIL 並提示跑 `um-renew.py --force`）**、
`renew-watchdog.log` 最後一行、`log health`（看門狗留下的日誌快照：輪替狀態、24 小時失敗數、快照新不新）、
排程 `\UMGenAIProxy-Renew` 與 `\UMGenAIProxy-Models` 的狀態與下次執行時間。

> 為什麼要單獨一列：JWT 的 `exp` 只是本地宣稱。2026-10-25 就出現過「JWT 顯示還有 4.7 小時、gateway 已經 401」
> 的情況，只看剩餘時間的健康檢查會給出綠色。詳細事故說明見上面「JWT `exp` 不是有效性證明」。

### `/diagnostics`：代理端可觀察性

`serve` 現在多了一個需要 `local-api-key` 的端點：

```powershell
$key = (Get-Content "$env:USERPROFILE\.um-opencode\local-api-key" -Raw).Trim()
curl.exe -s -H "Authorization: Bearer $key" "http://127.0.0.1:8788/diagnostics?probe=1&log=1"
```

回傳 `proxy`（pid／啟動時間／uptime／build）、`token`（剩餘秒數／到期時間）、`session`
（`renewing`、`loginRequired`、`phase`、`attempt`、`deadlineAt`、`lastError`、`retryAfterSeconds`）、
`stats`（累計請求、上游失敗、重試次數、最後一次失敗訊息）、可選的 `log`（proxy.log 近 24 小時統計）
與 `upstream`（即時探測上游）。

**復原 campaign 狀態**：`phase` 在背景登入時是 `renewing`，成功後清掉 `login-required`；
整個約 180 秒窗口仍失敗才變 `login_required`，同一個 token 30 秒內請求不再重開（回 401）。
`session.renewing` 也會檢查跨进程的 `renew-watchdog.lock`。`/diagnostics?probe=1` 會實測目前 token；
它只發一次上游請求，不會觸發重試或登入。

每次上游失敗都會多記一行 `upstream failed: <型別>: <訊息>`，非 DSH 的重試記
`... failed (attempt 1/4); retrying: ...`／`... answered 503 (attempt 1/4); retrying`。
**502 只在「還沒開始送回應」時才送出**；已經開始串流的請求不會被第二個回應污染，而是直接斷線。
聊天 POST 的重試由 DSH 的 `llm-retry` 負責（3 秒固定、最多 60 次）；非 DSH 呼叫端才用代理端
1／3／6 秒的三次重試。

## 日誌：輪替、健康檢查與設定頁檢視

以前四條日誌各寫各的檔，`renew-watchdog.log` 從 2026-10-22 起只增不減（到 11-13 已 6,472 行），
而續期出問題時沒有任何地方看得到。現在由 `scripts/um_logs.py` 統一擁有「輪替」與「判斷」：

| 檔案 | 誰寫的 | 輪替 |
| --- | --- | --- |
| `renew-watchdog.log` | `scripts/um-renew.py` | ✅ 8 MB，保留 `.1`／`.2`／`.3` |
| `um-models-sync.log` | `scripts/um-models-sync.py` | ✅ 同上 |
| `plugin.log` | `lib/plugin-log.js`（外掛的 `warn()`） | ✅ 同上 |
| `proxy.log` | `um_opencode_setup.py serve` | ❌ 由代理自己在啟動時輪替 |

`proxy.log` 刻意不交給看門狗：代理開著的時候檔案被佔用，Windows 上 `os.replace` 會失敗，
而代理本來就會在 `serve` 啟動時把它改名成 `proxy.log.1`。與其兩邊搶同一個檔，不如各管各的。

`plugin.log` 是後來補的：宿主的 `ctx.logger` 只寫 console，DSH 關掉之後「喚醒失敗」「關機清理失敗」
這種一次性事件就查不到了。現在 `warn()` 除了寫 console，也追加一行到 `~/.um-opencode/plugin.log`
（本地時間，格式跟看門狗日誌一致，方便對時），由同一個看門狗輪替。`info()` 刻意不落地——
例行訊息會把檔案灌爆，而真正需要事後追查的是警告。

這個檔是**選配**的：還沒發生過警告時它不存在，設定頁顯示「還沒有警告」而不是紅字「不存在」。
把「正常」畫成「故障」比不畫更糟。

### 什麼時候跑

併進既有的 5 分鐘看門狗，沒有新增排程。`watchdog_cycle()` 一開頭先 `tidy_logs()`，
輪替完把快照寫到 `~/.um-opencode/log-health.json`，設定頁只讀這個檔，不會為了顯示日誌去叫 Python。

```powershell
python -B scripts\um_logs.py --json      # 只印快照，不動檔案
python -B scripts\um_logs.py --clean     # 輪替 + 寫快照（看門狗跑的就是這個）
python -B scripts\um_logs.py --check     # 有問題才 exit 1，適合塞進其他腳本
```

### 判斷規則只有三條

1. 24 小時內續期失敗 ≥ 3 次；
2. 最後一次成功續期超過 30 分鐘（token 壽命約 8 小時，30 分鐘沒成功代表看門狗卡住了）；
3. 輪替本身出錯（檔案被佔用、權限不足）。

刻意不做的事：不改日誌格式、不架集中式日誌伺服器、不動 `proxy.log` 自己的輪替。
`renew-watchdog.log` 的格式是 `[2026-11-13 19:42:12] 訊息`，`um_logs.py` 只讀尾巴 2 MB 來數失敗次數，
不會把整個檔讀進記憶體。

### 快照凍住 = 檢查器自己停擺

上面三條規則都由 `snapshot()` 在**跑的時候**判斷，所以它們有一個共同的盲點：看門狗不跑的時候，
`log-health.json` 就凍在最後一次寫入的狀態，而那份凍住的快照仍然寫著「沒有問題」。
檢查器死掉本身不會產生任何告警——這正是最需要被發現的情況。

所以新鮮度由**讀取端**判斷，不是由寫入端宣告：

- `snapshot()` 把 `checkedAt` 和 `staleAfterSeconds`（15 分鐘＝三個看門狗週期）一起寫進快照；
- 設定頁的 `/logs` 算出 `ageSeconds` 與 `stale`，卡片顯示「快照時間」，過期時紅字寫
  「快照已 N 分鐘未更新（看門狗每 5 分鐘跑一次），續期檢查可能停擺了」；
- `um-health.py` 的 `log health` 一列同樣判年齡，過期就 WARN。

沒有 `checkedAt` 的快照一律當成過期：無法證明新鮮，就當成不新鮮。

### 一次失敗只算一次（2026-11-13）

第一版把 `auto-login failed with exit code 1`、`did not produce a usable token`、`retrying in N min`
都當成失敗標記。但一次失敗的週期會依序寫出：隱藏桌面失敗、可見視窗重試失敗（兩行 `auto-login failed`）、
一行 `did not produce a usable token`、三行 `retrying in …`——**一次失敗被數成 4 次**，
單獨一次就觸發「24 小時內 ≥ 3 次」的告警。這種誤報比沒有告警更糟：它會訓練人忽略告警。

現在只認「一個週期的最後一句」：`did not produce a usable token`、`lock is unavailable`、
`auto-login could not run`。逐次嘗試與退避倒數都不算，因為它們是同一件事的過程，不是新事件。

### 設定頁的「日誌」卡

`GET /logs` 回傳快照（沒有快照時回 `available: false`，不是 500），`POST /logs/rotate` 立刻跑一次清理。
卡片每 30 秒更新一次（狀態卡是 5 秒），列出每個檔的大小／備份數／最後修改時間、上次成功續期、
24 小時失敗次數，有問題時逐條列出，沒問題就寫「沒有發現問題」。

## 用量統計

設定頁多一張「用量」卡，回答「總共反代用掉多少」。它把兩種資料分開講，因為**起點不同**：

| | 來源 | 起點 | 為什麼 |
| --- | --- | --- | --- |
| **token** | `llm/stream` 的 `usage` 區塊 | 外掛安裝後 | `proxy.log` 只有存取行，沒有 token；只有串流看得到 |
| **請求次數** | `proxy.log`（含三份輪替備份） | 日誌還留著的範圍 | 存取行可以回填，實測可以追到 2026-09-27 |

兩個檔各由一個行程寫，沒有跨行程鎖：

- `~/.um-opencode/um-usage.json` — host 寫（`lib/usage.js`）。`totals` / `byModel` / `byDay` / 最近 50 筆。
- `~/.um-opencode/um-log-usage.json` — 看門狗每 5 分鐘掃一次 `proxy.log` 寫的請求數。

請求次數只算 `/v1/` 底下的路徑：`/health` 與 `/diagnostics` 是工具在問自己，算進去只會讓數字失真。

```powershell
python -B scripts\um-usage.py             # 掃一次，寫 um-log-usage.json
python -B scripts\um-usage.py --json      # 只看結果，不寫檔
```

### token 是怎麼算的

DSH 給 `llm/stream` 的 `usage` **不是** OpenAI 形狀，是五桶：

```json
{ "inputTokens": 334162, "outputTokens": 807,
  "cacheReadTokens": 323584, "cacheWriteTokens": 0,
  "reasoningTokens": 0, "totalTokens": 658553 }
```

關鍵差別：**`inputTokens` 只算沒命中快取的那段**，而 `totalTokens` 含快取。
所以 `prompt = inputTokens + cacheReadTokens + cacheWriteTokens`，
`total` 一律由 `prompt + completion` 自己算，**不採信 `totalTokens`**——
拿它跟 prompt 相加會得到一個誰都對不上的數字。

這不是我們的發明：DSH 自己的 harness 就是這樣定義的
（`knownPrompt = inputTokens + cacheReadTokens + cacheWriteTokens`，
`uncachedInputTokens` 更是直接寫在型別名裡）。換句話說，這張卡上的
「Prompt tokens」與上游 `prompt_tokens`、與 DSH 帳單是**同一個口徑**。

OpenAI 形狀（`prompt_tokens` 已含快取）也認，兩條路徑不會互相污染。

> v1 帳本就是踩了這個坑：prompt 記成 `inputTokens`、total 記成 `totalTokens`，
> 卡片上三欄湊不起來（合計 118.8M，prompt 卻只有 0.76M）。因為
> `total = input + output + cache`，所以 `真實 prompt = total - completion`
> 可以精確導回來，v2 讀到 v1 時**就地修好**（`repairedFrom: 1`），不是丟掉。

### 已知限制

token 是**上游回報的帳**，不是我們自己數的：我們記下 provider 在 `usage` 區塊裡宣稱的數字，
不重新分詞、也不估算。它與 DSH 帳單一致，但與「實際字元數 ÷ 3」之類的粗估不會一樣。

還有一點：這本帳只算**經過 DSH 的 `llm/stream`** 的請求。直接打 `127.0.0.1:8788` 的工具
（例如模型同步、其他 CLI）不會出現在 token 統計裡——它們只反映在 `proxy.log` 的請求次數。

`usage` 區塊由 provider 決定要不要回報。如果上游不回報，token 這段會一直是 0——卡片會直說
「provider 還沒回報 usage」，不會拿 0 假裝是「沒用量」。

## 注意事項

- **要重啟 DSH host 才會生效**：外掛是 `%USERPROFILE%\.dsh\profiles\desktop\node_modules\dsh-um-proxy-ondemand`
  的 junction 指向這個目錄，但 host 是在啟動時載入 `lib/`，改完原始碼必須重啟 host。
- **舊的每 2 分鐘保活排程已被停用**（不是刪除）：
  ```powershell
  schtasks /Query /TN "\UMGenAIProxy"                     # 應顯示 Status: Disabled
  schtasks /Change /TN "\UMGenAIProxy" /DISABLE           # 停用（已做過）
  schtasks /Change /TN "\UMGenAIProxy" /ENABLE            # 要改回常駐就開這個
  ```
  停用前它每天約啟動 720 次 python（每次都在 bind 失敗後退出），也讓「閒置自動關閉」失去意義。
- `%USERPROFILE%\.um-opencode\proxy.pid` 是 8787／8788 共用的舊 pid 檔；排程停用後它會停在最後
  一個死 pid。本外掛刻意不讀它，只用 `ondemand-8788.state.json`。
- **OpenCode 直連 8788**：`~\.um-opencode\opencode.json` 的 `baseURL` 是 `http://127.0.0.1:8788/v1`。
  DSH 的按需喚醒只在 DSH 發請求時生效；若你單獨開 OpenCode 而代理正好閒置關閉，OpenCode 會連不上
  （DSH 一用又會被叫起來）。要兩邊都無感，得再做一個「有人連埠就喚醒」的觸發器，目前沒做。

## 回復方式

1. 把外掛從 profile 拿掉：
   - `%USERPROFILE%\.dsh\profiles\desktop\package.json` 刪掉 `dependencies` 的
     `dsh-um-proxy-ondemand` 與 `dsh.bundle.bundles` 的同一項
     （備份：同目錄 `package.json.bak-before-ondemand-*`）。
   - 刪除 `%USERPROFILE%\.dsh\profiles\desktop\node_modules\dsh-um-proxy-ondemand`
     （目錄連結）。
2. 還原常駐排程（排程只是被停用，直接啟用即可；若已被刪除才需要重建）：
   ```powershell
   schtasks /Change /TN "\UMGenAIProxy" /ENABLE
   # 或從匯出的 XML 重建：
   schtasks /Create /TN "\UMGenAIProxy" /XML `
     "<你匯出的 um-proxy-task-export.xml>"
   ```

## 穩定性硬化（2026-10-25 第三輪）

2026-10-25 的事故：JWT 顯示還剩 4.7 小時，gateway 卻從發放後約一小時起一路 401；同時一個殘留的
Chrome 佔住私有 profile 卻沒有 debug port，續期每次都 `auto-login skipped`。除了修掉那兩件事，
這一輪把「同樣的坑不會再靜默發生」補起來：

| 改動 | 解決什麼 |
| --- | --- |
| `\UMGenAIProxy-Renew`、`\UMGenAIProxy-Models` 都設 `StartWhenAvailable` | 機器休眠／關機期間錯過的排程，恢復後立刻補跑（10-23 曾因此 11 小時沒續期） |
| `/diagnostics` 新增 `proxy.build`（`um_opencode_setup.py` 的 SHA256 前 12 碼） | 分得出「跑著舊碼的代理」與「已修好但沒重啟」 |
| `um-health.py` 新增 `proxy build`、`proxy restarts (24h)` 兩列 | 前者對不上就 FAIL 並提示重啟；後者用「啟動次數多 + 目前 uptime 很短」判斷崩潰迴圈 |
| `serve` 啟動時把超過 8 MB 的 `proxy.log` 輪替成 `proxy.log.1` | 日誌不再無限長大（24h 掃描本來就只讀尾端 4 MB） |
| `um-models-sync.py` 代理睡著時改直連 `https://chat.genai.um.edu.mo/api/models` | 夜間 `--auto` 不再整段 `skipped: the proxy is not reachable` |
| `setup status` / `stop` 自動偵測 8788／8787，不再假設 `DEFAULT_PORT=8787` | 以往會對健康的 8788 代理回報 `Proxy: stopped`，`stop` 也殺不到（PID 檔與 listener 不一致時改以命令列找 `serve` 進程） |

用法：

```powershell
python scripts\um-health.py
python %USERPROFILE%\.um-opencode\um_opencode_setup.py status     # 自動認 8788
python -C "import py_compile; py_compile.compile(r'%USERPROFILE%\.um-opencode\um_opencode_setup.py', doraise=True)"
```

`proxy.build` 對不上時，重啟代理讓它載入新檔：

```powershell
python %USERPROFILE%\.um-opencode\um_opencode_setup.py stop
python -B %USERPROFILE%\.um-opencode\um_opencode_setup.py serve --port 8788 --ignore-console-events --log-file %USERPROFILE%\.um-opencode\proxy.log
```


## 穩定性修正（2026-10-27）

這輪保留 DSH 的 provider／串流介面，修正生命週期與輔助腳本：

- 健康檢查要求 HTTP 200、正確 service、完整 JSON，限制回應 64 KiB；總逾時不會被持續傳送的小封包延長。`service` 設定也會實際生效。
- 每個埠的啟動／停止依呼叫順序排隊，並行喚醒共用結果。Python 啟動失敗會正常回傳錯誤；提早退出不再等完整逾時，逾時後先回收自己啟動的子行程，最多補救一次。
- 實際生命週期使用非同步 netstat／CIM／taskkill，避免 Windows 子命令阻塞 DSH 的 event loop。自啟代理的熱路徑沿用 ChildProcess handle；沿用外部代理時可能另查非同步 netstat。前文延遲數字是早期版本的歷史測量，未代表本輪效能基準。
- 終止前逐一核對 Python 安裝路徑（同目錄的 python.exe／pythonw.exe 視為同一組）、完整腳本路徑、`serve` 與唯一埠號。無法確認時保留行程，不使用舊 PID 檔補猜。
- 啟動清理讓新請求優先；閒置停止開始後，新請求等待停止完成再喚醒。串流進行中不啟動閒置計時；卸載時等待目前串流結束，再清理代理，不重新布署計時器。停止失敗會保留錯誤並於下個閒置週期重試。
- 狀態檔以暫存檔原子替換；節流期間讀取可取得記憶體中的最新狀態。port、啟動逾時與閒置時間會先驗證。
- 續期改用作業系統檔案鎖，無法取得鎖時不登入；行程退出後自動釋放，不因鎖檔年齡而驅逐仍在工作的行程。`renew-watchdog.lock` 會保留在磁碟，檔案存在不代表鎖仍被持有。
- Chrome 清理限定完整 `--user-data-dir` 路徑，不匹配其他同名 browser-profile；保留 debug 模式與 renderer／utility 子行程。gateway 探測須取得真正的模型 JSON；網路故障回傳 3，登入後無法確認 token 時回報失敗並退避。
- 健康工具對異常 JSON／JWT 回報失敗項目並繼續檢查；HTTP 503 不再當成休眠，停用排程會警告，CSV 日期中含逗號也能解析；看門狗日誌只讀最後 64 KiB。
- 模型同步以獨立的 OS 鎖保護每個設定檔，使用唯一暫存檔與備份名稱；先備份全部目標，再寫入。中途失敗時回復已寫入且未被別人再修改的檔案，並保留備份。`.models-sync.lock` 側檔會持續存在；純檢查模式不建立鎖、備份或日誌。`--apply`／`--auto`／`--check` 互斥；異常或重複模型 ID 會拒絕同步。上游明確撤回圖片能力時也會覆寫註冊表中的舊宣告。
- `um-recover.ps1` 區分 gateway 拒絕與網路未知，不以模糊的 `healthy` 字串或本機 models 200 就宣告上游正常；登入後會再探測 gateway。

### 2026-10-27 17:55：token 在 `exp` 之前就被 gateway 丟掉

兩次事故（10-25 13:07 發、14:08 起 401；10-27 16:52 發、約 17:52 起 401）都是同一個形狀：
JWT 的 `exp` 還有 8 小時以上，gateway 卻已經不認這個 session。也就是說 **`exp` 是上限，不是保證**，
伺服端會在簽發後約 30–60 分鐘內結束 session（10-27 晚間又觀測到 17:57 簽發、18:27 就被拒，只撐了 30 分鐘）。

- `um-renew.py` 改為「按年齡續期」：`MAX_TOKEN_AGE_SECONDS = 25 分鐘`（原本 50 分鐘，30 分鐘那次事故後收緊），
  超過就主動換，不等 `exp` 逼近；加上每 5 分鐘一次的 gateway 探測，最壞情況的 401 窗口約 5 分鐘。
- gateway 探測失敗會重試一次（15 秒逾時 × 2）：10-27 那次就是一顆 15 秒逾時把續期跳過去了，
  下一秒請求就吃到 401。
- 若兩次探測都連不上，但 token 已超過 15 分鐘，仍照樣續期（寧可多換一次，也不要讓使用者看到 401）。
- `open_login_window()` 的「等除錯埠」由 8 秒放寬到 20 秒，`auto_login()` 找不到視窗時最多重試 3 次並各等 1 秒：
  17:55 那次代理端記的是 `auto-login skipped: no login window with a debug port is open.`，
  其實只是 Chrome 還沒把埠開出來。
- 續期後仍會用 gateway 驗一次；被拒就記 `token rejected by the gateway right after login` 並退避，不寫假的成功。
- 同一輪把「代理本身」也納入看門狗：`ensure_proxy()` 在每次執行開頭檢查 `http://127.0.0.1:8788/health`，
  沒人聽就自己 `serve` 起來並等 `/health`（最多 30 秒）。搭配外掛的常駐模式，DSH 關著或重啟中也不會出現
  「8788 沒人聽」的空窗（實測：`taskkill` 掉代理後跑一次看門狗 → `proxy was down; started it (pid 6920)`）。

驗證：`um-renew.py --status` 顯示 `issued at` 與新的續期條件（`older than 25 min`）；`--probe` 回 `gateway: ok (HTTP 200)`；
token 有效時排程本體 372 ms 靜默結束；`um-health.py` 的 `gateway accepts token` 為 HTTP 200。

`alwaysOn` 的行為由 `node test/always_on.mjs` 驗證（9 項：啟動即喚醒、閒置不關、狀態端點 `alwaysOn`／
`idleTimerArmed: false`、卸載不帶走代理）。

可重複執行的隔離回歸測試：

```powershell
npm test
```

需要 Node.js 24（外掛接線測試使用實驗性的 module mock）與 `python`。
`npm test` 不啟停正式 8788、不開真實登入瀏覽器、不讀真實憑證：生命週期測試在隨機回環埠啟停 `test/fixtures/proxy.py`，其餘登入／排程／設定檔故障由 mock 與暫存檔驗證。自訂測試 Python 可設定 `UM_TEST_PYTHON`；這不改變正式代理的 Python 設定。

本輪部署後須重啟 DSH host 才會重新載入 JS；排程腳本於下次排程執行時載入新碼。這裡的自動化測試不等於已完成真實 DSH 對話或 Duo 登入驗證。


## 自動續期穩定性修正（2026-10-28）

保留目前常駐保活與 token 25 分鐘年齡續期策略，補強排程執行的一致性：

- 整輪保活、gateway 探測、退避判斷與登入共用 OS 互斥鎖；重疊排程取得鎖失敗就退出，避免在鎖外重複啟動代理。取得鎖後重新讀取 token 時間資訊。
- 代理埠有監聽者卻不健康時不再重複啟動；子行程提早退出就立即回報，啟動逾時則終止並回收該次建立的子行程。代理無法恢復時，即使 token 可用也回傳結束碼 2。
- 登入輸出改寫暫存檔，僅讀最後 16 KiB；登入逾時會終止並等待登入 Python 父行程退出。既有 Chrome 仍依私有 profile 清理規則處理。
- 非法、超大或非有限 JWT 時間值會被忽略；退避時間若因時鐘回撥落在未來，會允許重新判斷。退避檔以原子替換寫入。
- `npm test` 自動收集 Python 穩定性測試。所有測試中的保活、gateway 與登入均隔離或 mock，不使用真實登入憑證。

排程下一次執行會自動載入新的 Python 腳本。本輪未觸發真實續期或 gateway token 探測；需要 Duo 核准時仍須人工完成。

## 隱藏桌面登入與續期時鐘（2026-11-02）

這一輪不改變「按需喚醒 ＋ 25 分鐘年齡續期」的策略，只修看門狗自己製造的兩個問題：

- **登入不再彈窗**：新增 `scripts/um_hidden_window.py`，把登入 Chrome 放到私有 Win32 桌面
  （`CreateDesktopW` ＋ `STARTUPINFO.lpDesktop`，桌面名 `um-login-hidden`），並把 debug 埠發佈到
  `~\.um-opencode\browser-debug-port`。`open_login_window()` 見到可用埠就不再開新視窗、`auto_login()`
  直接 attach，代理自己的 401 補救路徑同樣受益。只有隱藏桌面那次登入失敗（Duo 沒人按、憑證變了）
  才退回可見視窗，且 10 分鐘內只彈一次（`renew-watchdog.visible-prompt`）。`UM_HIDDEN_LOGIN=0` 可
  退回舊行為。
- **續期時鐘改用成功紀錄**：同一個 session 重登會拿到同一顆 token，JWT `iat` 不會前進；舊的
  「簽發 25 分鐘就續期」於是每 5 分鐘重登一次。現在改看 `renew-watchdog.last-success`
  （`attempt_login()` 經 gateway 確認後才寫入；檔案缺失就回退 token 檔 mtime），`--status` 同時印
  `issued at` 與 `renewed at`。

驗證：`test/hidden_window_stability.py` 15/15（離線，只驗桌面／埠檔／PID 檔邏輯與 `--status`、`--ensure`、
`--close` 的決策，不開真的 Chrome）；`test/renew_stability.py` 的 `AgeRule`（時鐘來源、`iat` 凍結不重登）
與 `LoginWindowStability`（先隱藏、失敗才一個可見窗、冷卻期不再彈、沒有隱藏瀏覽器就不重試）6/6。
`um-renew.py --status` 的實際輸出見「續期時鐘」。本輪沒有觸發真實續期或 Duo 登入。

## 隱藏桌面登入其實一次都沒成功（2026-11-03）

上一輪上線的隱藏桌面，在真實排程上一次都沒成功過：`renew-watchdog.log` 裡每一輪都是
`hidden login window unavailable (the browser did not publish a DevTools port); the window will be visible`
（當天 9 次），也就是每次都退回可見視窗——功能寫了但等於沒生效。

- **根因**：`ensure_hidden_chrome()` 在 `CreateProcessW` 之後立刻 `CloseDesktop`（原本寫在 `finally`
  裡），而新行程此時還沒開啟那個桌面。桌面被銷毀，正在啟動的 Chrome 以 `0xC06D007E` 結束，
  DevTools 埠自然永遠不會出現。`Popen` 走的是另一條路徑（`STARTUPINFO.lpDesktop` 由 `subprocess`
  處理、桌面已經由父行程建立），所以手動測試容易看起來是好的。
- **修法**：把 `wait_for_devtools()` 包進 `try/finally`，確認瀏覽器起來後才關桌面。
- **順帶**：命令列改用 `subprocess.list2cmdline()` 組（原本是手動加引號，profile 路徑含空格或引號會
  被切成多個參數）。

實測（同一台機器、同一份 profile）：修好前 3/3 次 `devtools=False`，修好後 3/3 次 `devtools=True`；
`--ensure` 起好的瀏覽器 20 秒後仍在（`--status` 的 `desktopWindows` 有 `GENAI Chat (Open WebUI)`）；
`um-renew.py --force` 端到端走完，日誌出現 `login browser started on the hidden desktop (port 5050)`
且沒有再退回可見視窗。回歸測試 `DesktopLifetime`（3 支）把修法釘住：把 `CloseDesktop` 改回原本位置，
`test_the_desktop_stays_open_while_the_browser_starts` 立刻失敗並指出
`desktop was closed before the browser came up`。

驗證：Python 全套 53 支（`hidden_window_stability` 15、`scripts_stability` 19、`renew_stability` 19）在
非沙箱環境全綠；`node test/efficiency_unit.mjs` 10/10。

## 殘留的 PID 檔會殺錯人（2026-11-03）

登入成功後，`um_opencode_setup.py` 會用 `Browser.close` 關掉那個瀏覽器，但它只清 `browser-debug-port`，
**`hidden-window.pid` 留了下來**。而 `stop_hidden_chrome()`（`--close` 與續期失敗退回可見窗時都走它）
原本是「讀到 pid 就 `taskkill /PID`」。Windows 會回收 pid，所以那個號碼遲早會屬於別的行程——屆時
`--close` 就會隨機殺掉一個跟你無關的程序。

- **修法**：只有當 `profile_browser_pids()` 真的從命令列認出這個 profile 時，該 pid 才具備被殺的資格；
  沒有任何行程持有該 profile 就只清檔案、不動手。
- **順帶**：`--status` 現在只在 DevTools 真的回應時才回報 `pid`，否則回 `null`——留著一個死掉的號碼
  只會誘導人（或腳本）去殺它。

實測：殘留 pid `18132`（已死）下 `--close` → `{"stopped": [], "cleared": [...]}`，什麼都沒殺；
`--ensure` 起一個真的（pid `5780`）再 `--close` → `{"stopped": [5780]}`，行程確實消失。回歸測試
`StalePidFile`（4 支）蓋住這兩條路徑與 `--status` 的兩種情況。

驗證：Python 全套 **57 支**全綠（`hidden_window_stability` 19、`scripts_stability` 19、`renew_stability` 19）。

## 給貢獻者

```powershell
npm test
```

`npm test` 依序跑五組：

| 指令 | 內容 | 碰得到 8788 嗎 |
| --- | --- | --- |
| `npm run test:unit` | 純單元：`efficiency_unit`、`paths_unit`（含舊家目錄腳本退回 vendor 的協議檢查）、`usage_unit`、`retry_policy_unit`（3 秒 × 60、安全白名單、不重試未知結果）、`schedules_unit`（排程 spec／ownership／single-flight／bridge 錯誤處理）、`client_bundle.test`（設定頁 bundle 載入契約） | 不會 |
| `npm run test:always-on` | 常駐模式 9 項（啟動即喚醒、閒置不關、狀態端點、卸載不帶走代理） | 隨機回環埠 |
| `npm run test:stability` | `proxy_stability` ＋ `plugin_stability`（後者要 `--experimental-test-module-mocks`） | 隨機回環埠 |
| `npm run test:settings` | 設定頁 API（`lib/settings-api.js`） | 不會 |
| `npm run test:scripts` | Python 全套 `*stability.py`：`session_recovery_stability`（快速 503／背景 campaign／鎖）、`recovery_state_stability`（共享狀態協議）、`visible_login_stability`（可見登入 helper）、`recovery_blackbox_stability`（真實代理子程序＋假 gateway 的黑箱復原）等 | 不會 |

幾個約定：

- **要 Node.js 24** 跑測試（`plugin_stability` 用實驗性的 module mock）；外掛本身在 22 以上就行。
- **`UM_TEST_PYTHON`** 指定測試用的 Python；不影響正式代理用的那一個。沒設就自動偵測。
- 生命週期測試在隨機回環埠啟停 `test/fixtures/proxy.py`，不會動到正式 8788，也不會開真實登入瀏覽器或讀真實憑證。
- **測試不能依賴這台機器。** `detectPython` 會掃 `C:\Python3*`，所以在裝了 Python 的機器上「什麼都找不到」那條測試會假性失敗——用 `detectPython(env, { systemRoot: <不存在的目錄> })` 把那一檔關掉。同理 `renew_stability` 要把 `LAST_SUCCESS_FILE` 指到暫存目錄，否則「距上次成功續期超過 25 分鐘」會讓測試忽然開始登入，通過與否取決於上一次真實續期是多久以前。
- 單跑一支：`node test/always_on.mjs`、`node test/retry_policy_unit.mjs`、`node test/schedules_unit.mjs`、`python -B -m unittest discover -s test -p "session_recovery_stability.py"` 之類。若環境的 Node 子程序受限，Node 的 `node --test` 可加 `--test-isolation=none`；正常 host 不需要。
- **不要 commit 本機化設定。** `cordis.patch.yml` 保持通用值（`port`、`alwaysOn`、`manageSchedules`）；`package.json` 不要寫死某台機器的路徑。個人路徑留在**自己的 profile** 或設定頁。README 範例用 `%USERPROFILE%` 或 `<本 repo 目錄>`。
- 改 `lib/client.js` 不需要建置步驟（手寫的模組載入器格式），存檔後重新整理頁面就生效；**新增**設定分頁才要重啟 DSH。
- 行為改動請附一支釘住它的回歸測試。這個 repo 的既有慣例是「測試名稱直接說明它防的是哪個事故」。
- **換掉 `vendor/um_opencode_setup.py`** 時：同時更新 `vendor/README.md` 的大小、行數與 sha256 前 16 碼（用 `Get-FileHash` 或 `sha256sum` 對實際檔案），保留 `.gitattributes` 的 `text eol=lf`——換行被轉成 CRLF，雜湊就對不上了。`npm run test:unit` 只驗證副本存在、開頭是代理腳本；雜湊要手動核對。家目錄副本的 `resolveScript()` 協議檢查要一起測。

## 授權

本專案的程式碼（`lib/`、`scripts/`、`test/`、文件）是 MIT，見 [LICENSE](LICENSE)。

`vendor/um_opencode_setup.py` **不是**本專案所寫：它是 UM 校內發放的工具，著作權屬原發放單位（澳門大學）。放在這裡只是為了讓外掛在乾淨的機器上能直接運作；若原發放單位要求移除，刪掉 `vendor/` 目錄即可，外掛會退回「家目錄必須自備腳本」的行為並給出對應的錯誤訊息。詳見 [`vendor/README.md`](vendor/README.md)。
