# 是否用 Rust 重寫？—— 2026-12-17 評估

## 結論

**現在不建議把整個代理／續期工具鏈重寫成 Rust。** 對「單一使用者的本機
DSH 外掛」這個目標，Python 不是瓶頸：模型推理與 UM 網路的等待是秒級，
本機代理的 SSE 轉發開銷是毫秒級，常駐記憶體約 44 MB。重寫的成本與長期
分叉風險遠大於可量化的體感收益。

只有在以下情況才值得把 **Rust sidecar** 拿出來做：需要同時服務大量並行
stream、要求冷啟動 < 50 ms／常駐 < 16 MB、或部署環境不能帶 Python。
這時也應只先換掉 HTTP/SSE 代理的熱路徑，保留 Python 登入工具，而不是大爆炸重寫。

## 現在的開銷在哪（量測）

### 1. SSE 轉發（2026-12-17，本機回環）

用假的 localhost gateway 送 20,000 個 SSE event（每個 payload 80 bytes，
總 body 約 1.6 MB）：

| 路徑 | 中位數（7 次） |
| --- | --- |
| 直連 gateway | 235.8 ms |
| 經 `vendor/um_opencode_setup.py` 代理 | 286.7 ms |

代理額外開銷約 **50.8 ms／20,000 events ≈ 2.54 µs／event**（含 chunked
解碼、寫出、flush）。一次模型回覆通常幾百到一兩千個 event，代理的總成本
大約 **1–5 ms**，相對於模型與網路的幾百 ms 至幾秒是可忽略的。

### 2. 常駐資源

- 代理 `pythonw.exe`：Working Set **44.0 MB**、Private **29.3 MB**、
  4 threads、啟動後 15 分鐘 CPU 只有 **0.22 s**（大部分是 health 探測）。
- 同機 DSH Host 的幾個 Electron／Node process 合共 1 GB 以上 Working Set，
  Chrome 另計。代理只佔個位數百分比。
- 先前 README 量到的冷喚醒（spawn→可服務）是 **177 ms**，主要在 Python
  啟動與 import；`alwaysOn: true` 之下只在開機、重啟、當掉時發生。

### 3. 量測限制

- 開銷是同一台 Windows 機器、loopback、Python 3.14、無其他負載下的結果；
  上游也是同一支 Python 寫的假 gateway，所以「直連」本身也含 Python server
  成本。數字適合做「代理相對開銷」的數量級參考，不是生產 benchmark。
- Rust 版本未實作、未量測；下面 Rust 的數字是預期，不是數據。

## 如果要用 Rust，會賺到什麼、要付什麼

| 面向 | Python 現況 | Rust 預期 | 對目前使用者的實際影響 |
| --- | --- | --- | --- |
| SSE 轉發 | ~2.5 µs／event | 可能少一個數量級 | 每回覆省幾 ms；模型延遲主導，幾乎無感 |
| 冷啟動 | ~177 ms（Python import） | 單檔靜態二進位可望 ~10–30 ms | 只影響開機／重啟；alwaysOn 已隱藏大部分 |
| 常駐記憶體 | 44 MB WS | 預期個位數～十幾 MB | 省幾十 MB，但相對 DSH + Chrome 很小 |
| 並行 stream | thread-per-connection（GIL） | async、多核 | 單人用量冇分別；幾百並行才明顯 |
| 不用 Python 執行期 | 要偵測 python／pythonw、PATH | 單一執行檔 | 部署少一個依賴，但多一個二進位要更新／簽章 |
| 維護 | 跟上游 UM Python 工具同步 | 自行重寫、上游更新要手動追 | **最大成本**：4,004 行 vendor（含登入自動化） |

### 重寫的真實範圍

DSH 外掛的 Host 半（Node/Electron）與設定頁 client 受 DSH 插件架構
限制，仍必須是 JS；Rust 只能換掉 `vendor/um_opencode_setup.py` 與
`scripts/*.py`。而 vendor 內含：

- OpenAI 相容 HTTP/SSE 代理＋watchdog 螺紋；
- 瀏覽器登入自動化（Chrome DevTools WebSocket 驅動 /auth → ADFS → Duo）；
- Windows DPAPI 帳密、隱藏桌面（`CreateDesktopW`）、行程樹終止；
- token 驗證、模型清單同步、診斷與安裝器 CLI；
- 我們在其上疊加的背景復原 campaign、共享狀態、鎖與 takeover。

對應 Rust crate 都存在（tokio／hyper、tungstenite、reqwest、rusqlite、
windows 等），但登入與 Duo 流程是最容易壞、最需要真機驗證的一段。
目前 153 個 Python 測試（另有 JS 測試）也要一併移植或重寫；還未計 CI、簽章與防毒白名單。
這是以「週」計的項目，不是壓縮在一個 patch 的優化。

## 建議路線

1. **短期**：維持 Python，先把結構與失敗模式收乾淨（本次已抽
   `lib/status-readers.js`、前端輪詢 hook、並補設定頁 bundle smoke test）。
2. **若痛點是啟動／安裝**：先用 alwaysOn 和 watchdog 掩蓋（現在就是這樣）；
   若要把代理給多人／高並行或做獨立產品，再立一個 Rust spike。
3. **Rust spike 的驗收門檻**（只做 `/health`＋`/v1/chat/completions` 的
   relay，不碰登入）：
   - 同樣的 20,000 event benchmark，額外開銷要比 Python 少一個數量級；
   - 冷啟動 < 50 ms、閒置 RSS < 16 MB、100 個並行 stream 無掉字；
   - 透過既有狀態檔／HTTP 邊界與 Python 登入流程協作，不改 DSH 插件介面。
   過不到就不要繼續，保留 Python 並刪掉 spike。
4. **唔好一次過**把登入自動化都搬去 Rust；真係要搬，先有 spike 數據和
   真機 Duo 回歸測試再決定。

## 一句話

「用 Rust 會唔會提高效率？」——**轉發效率會提高少少（毫秒級、單人無感），
啟動同記憶體改善較明顯，但成本是整個登入工具鏈重寫及長期分叉；以現時
需求計，唔值得。等到有高並行、無 Python 部署或亞 50 ms 冷啟動的硬性
需求，才值得做一個只換代理熱路徑的 sidecar spike。**
