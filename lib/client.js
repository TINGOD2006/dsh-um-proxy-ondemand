/**
 * dsh-um-proxy-ondemand —— 設定分頁的瀏覽器端 bundle。
 *
 * 這裡是手寫的：沒有打包步驟、沒有編譯器，DSH 的 client 掃描直接把這個檔案
 * 當成模組載入器（`window.__ModuleLoader__`）格式讀。改完存檔之後只要重新
 * 整理頁面就會生效；新增分頁本身才需要重啟一次 DSH。
 *
 * 只 require('react')，其餘一切照 DSH 的 settings.section 插槽慣例：
 *   ctx.slots.inject('settings.section', () => ctx.slots.register({...}, Component))
 *
 * 資料一律走同源 HTTP 打 `/um-proxy-ondemand/api/*`（宿主端在 lib/settings-api.js），
 * 不碰 RPC —— 出錯時就是一個 HTTP 狀態碼，沒有「連線服務沒掛好」的分支要猜。
 *
 * 設計約束
 * --------
 * - 非受控欄位一律從宿主回來的 `settings.fields` 生成，不在前端重寫一份欄位表：
 *   加欄位只改 lib/settings-api.js 的 FIELD_SPECS。
 * - 密碼與金鑰都只單向送出，不留在 state 超過一次請求，也不回填。
 * - 任何一個區塊失敗都只讓那個區塊顯示錯誤，不讓整個分頁變成白畫面
 *   （分頁本身還有各區塊自己的 try/catch，最外層再包一層 ErrorBoundary）。
 */
;(function () {
  if (typeof window === 'undefined') return
  var loader = window.__ModuleLoader__
  if (!loader || typeof loader.load !== 'function') return

  loader.load({
    id: 'dsh-um-proxy-ondemand',
    factory: function (require) {
      var module = { exports: {} }
      var React = require('react')
      var h = React.createElement
      var useState = React.useState
      var useEffect = React.useEffect
      var useCallback = React.useCallback
      var useRef = React.useRef

      var API = '/um-proxy-ondemand/api'
      var POLL_MS = 5000
      var MESSAGE_MS = 6000
      /* 日誌快照由看門狗每 5 分鐘才重寫一次，輪詢得比狀態列慢。 */
      var LOGS_POLL_MS = 30000
      /* 用量是統計，變化更慢。 */
      var USAGE_POLL_MS = 60000
      /* Duo「記住此裝置」剩下這麼多天時，在復原卡片顯示提醒。 */
      var DUO_WARN_MS = 3 * 24 * 60 * 60 * 1000

      /* ---------------------------------------------------------------- 工具 */

      function requestJson(url, options) {
        return fetch(url, options).then(function (res) {
          return res
            .text()
            .then(function (text) {
              var data = null
              if (text) {
                try {
                  data = JSON.parse(text)
                } catch (err) {
                  data = null
                }
              }
              if (!res.ok) {
                var detail = data && data.error ? data.error : 'HTTP ' + res.status
                throw new Error(detail)
              }
              return data || {}
            })
        })
      }

      function getJson(path) {
        return requestJson(API + path, { method: 'GET', headers: { accept: 'application/json' } })
      }

      function postJson(path, body) {
        return requestJson(API + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(body || {}),
        })
      }

      function errorText(err) {
        if (!err) return '未知錯誤'
        return String(err.message || err)
      }

      function pad2(value) {
        return value < 10 ? '0' + value : String(value)
      }

      /** 人類可讀的剩餘時間；不知道就回 null。 */
      function humanDuration(ms) {
        if (typeof ms !== 'number' || !isFinite(ms)) return null
        var sign = ms < 0 ? '-' : ''
        var total = Math.round(Math.abs(ms) / 1000)
        var days = Math.floor(total / 86400)
        var hours = Math.floor((total % 86400) / 3600)
        var minutes = Math.floor((total % 3600) / 60)
        var seconds = total % 60
        if (days > 0) return sign + days + ' 天 ' + hours + ' 小時'
        if (hours > 0) return sign + hours + ' 小時 ' + minutes + ' 分'
        if (minutes > 0) return sign + minutes + ' 分 ' + seconds + ' 秒'
        return sign + seconds + ' 秒'
      }

      /** 檔案大小；不知道就回破折號。 */
      function humanBytes(bytes) {
        if (typeof bytes !== 'number' || !isFinite(bytes) || bytes < 0) return '—'
        if (bytes < 1024) return bytes + ' B'
        if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'
        return (bytes / (1024 * 1024)).toFixed(1) + ' MB'
      }

      /** 千分位；統計數字要能一眼看出量級。 */
      function humanCount(value) {
        var number = Number(value)
        if (!isFinite(number) || number < 0) return '—'
        return Math.round(number).toLocaleString('en-US')
      }

      /** 本地日期鍵，跟帳本的 byDay 同一個格式。 */
      function todayKey() {
        var date = new Date()
        return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate())
      }

      /** 最近 n 天的加總（含今天）。 */
      function sumDays(byDay, days) {
        var total = { requests: 0, chat: 0, failed: 0 }
        var now = new Date()
        for (var offset = 0; offset < days; offset += 1) {
          var date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset)
          var key = date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate())
          var bucket = byDay[key]
          if (!bucket) continue
          total.requests += bucket.requests || 0
          total.chat += bucket.chat || 0
          total.failed += bucket.failed || 0
        }
        return total
      }

      function humanTime(ms) {
        if (typeof ms !== 'number' || !isFinite(ms)) return null
        var date = new Date(ms)
        return (
          date.getFullYear() +
          '-' +
          pad2(date.getMonth() + 1) +
          '-' +
          pad2(date.getDate()) +
          ' ' +
          pad2(date.getHours()) +
          ':' +
          pad2(date.getMinutes())
        )
      }

      /* ------------------------------------------------------------------ CSS */

      var CSS = [
        '.umpod_section{display:flex;flex-direction:column;gap:16px;max-width:760px;font-size:13px;color:var(--dsw-alias-label-primary,#e6e6e6)}',
        '.umpod_title{margin:0;font-size:18px;font-weight:600;line-height:1.4}',
        '.umpod_lead{margin:0;font-size:13px;line-height:1.5;color:var(--dsw-alias-label-tertiary,#9a9a9a)}',
        '.umpod_card{border:0.5px solid var(--dsw-alias-border-l3,#333);border-radius:10px;padding:14px 16px;background:var(--dsw-alias-bg-layer-2,rgba(255,255,255,0.02))}',
        '.umpod_cardHead{display:flex;align-items:baseline;justify-content:space-between;gap:10px;margin:0 0 4px}',
        '.umpod_cardTitle{margin:0;font-size:14px;font-weight:600}',
        '.umpod_cardNote{margin:0 0 6px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary,#9a9a9a)}',
        '.umpod_grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px 18px}',
        '.umpod_kv{display:flex;flex-direction:column;gap:2px;min-width:0}',
        '.umpod_k{font-size:11px;letter-spacing:.02em;color:var(--dsw-alias-label-tertiary,#9a9a9a)}',
        '.umpod_v{font-size:13px;line-height:1.5;word-break:break-all}',
        '.umpod_ok{color:var(--dsw-alias-state-success-primary,#4ade80)}',
        '.umpod_warn{color:var(--dsw-alias-state-warn-primary,#fbbf24)}',
        '.umpod_err{color:var(--dsw-alias-state-error-primary,#f87171)}',
        '.umpod_field{display:flex;flex-direction:column;gap:6px;padding:12px 0;border-top:0.5px solid var(--dsw-alias-border-l2,#2a2a2a)}',
        '.umpod_field:first-of-type{border-top:0;padding-top:2px}',
        '.umpod_label{font-size:13px;font-weight:500;line-height:1.4}',
        '.umpod_hint{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary,#9a9a9a)}',
        '.umpod_input{height:34px;padding:0 12px;border:0.5px solid var(--dsw-alias-border-l4,#3a3a3a);border-radius:8px;background:var(--dsw-alias-bg-layer-1,rgba(0,0,0,0.15));color:inherit;font-size:13px;font-family:inherit;width:100%;box-sizing:border-box}',
        '.umpod_input:focus{outline:none;border-color:var(--dsw-alias-brand-primary,#4d6bfe)}',
        '.umpod_input[disabled]{opacity:.5}',
        '.umpod_checkRow{display:flex;align-items:center;gap:8px}',
        '.umpod_actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding-top:12px;border-top:0.5px solid var(--dsw-alias-border-l2,#2a2a2a)}',
        '.umpod_btn{border:0;border-radius:8px;padding:5px 14px;font-size:13px;font-family:inherit;cursor:pointer;background:var(--dsw-alias-label-primary,#e6e6e6);color:var(--dsw-alias-bg-layer-1,#111)}',
        '.umpod_btn:disabled{opacity:.4;cursor:default}',
        '.umpod_btnGhost{background:transparent;border:0.5px solid var(--dsw-alias-border-l4,#3a3a3a);color:inherit}',
        '.umpod_msg{font-size:12px;line-height:1.5}',
        '.umpod_table{display:flex;flex-direction:column;gap:2px;margin-top:10px}',
        '.umpod_tr{display:grid;grid-template-columns:1fr auto auto;gap:12px;padding:3px 0;font-size:12px;border-top:0.5px solid var(--dsw-alias-border-l2,#2a2a2a)}',
        '.umpod_tr:first-child{border-top:0}',
        '.umpod_th{font-size:11px;color:var(--dsw-alias-label-tertiary,#9a9a9a)}',
        '.umpod_num{text-align:right;font-variant-numeric:tabular-nums}',
        '.umpod_sub{margin:14px 0 6px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,#c8c8c8)}',
        '.umpod_problems{display:flex;flex-direction:column;gap:4px;padding-top:8px}',
        '.umpod_mono{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12px}',
      ].join('')

      function injectCss() {
        if (typeof document === 'undefined' || !document.head) return function () {}
        var marker = 'dsh-um-proxy-ondemand'
        var existing = document.querySelector('style[data-plugin-css="' + marker + '"]')
        if (existing) {
          existing.textContent = CSS
          return function () {}
        }
        var style = document.createElement('style')
        style.setAttribute('data-plugin-css', marker)
        style.textContent = CSS
        document.head.appendChild(style)
        return function () {
          if (style.parentNode) style.parentNode.removeChild(style)
        }
      }

      /* ------------------------------------------------------- 小型呈現元件 */

      function Card(props) {
        return h(
          'section',
          { className: 'umpod_card' },
          h(
            'div',
            { className: 'umpod_cardHead' },
            h('h3', { className: 'umpod_cardTitle' }, props.title),
            props.aside ? h('span', { className: 'umpod_msg' }, props.aside) : null,
          ),
          props.note ? h('p', { className: 'umpod_cardNote' }, props.note) : null,
          props.children,
        )
      }

      function KV(props) {
        return h(
          'div',
          { className: 'umpod_kv' },
          h('span', { className: 'umpod_k' }, props.label),
          h('span', { className: 'umpod_v' + (props.tone ? ' ' + props.tone : '') }, props.value),
        )
      }

      function Message(props) {
        if (!props.text) return null
        return h('span', { className: 'umpod_msg ' + (props.tone || '') }, props.text)
      }

      /** 一次請求的共用小工具：忙、錯誤、訊息。 */
      function useSubmit() {
        var busyState = useState(false)
        var busy = busyState[0]
        var setBusy = busyState[1]
        var errorState = useState(null)
        var error = errorState[0]
        var setError = errorState[1]

        var run = useCallback(function (task, onDone) {
          setBusy(true)
          setError(null)
          var pending = task()
          return Promise.resolve(pending)
            .then(function (result) {
              setBusy(false)
              if (onDone) onDone(result)
              return result
            })
            .catch(function (err) {
              setBusy(false)
              setError(errorText(err))
              return undefined
            })
        }, [])

        return { busy: busy, error: error, setError: setError, run: run }
      }

      /** 讓短暫的成功訊息在 ms 後自動消失。 */
      function useAutoClear(value, clear, ms) {
        useEffect(
          function () {
            if (!value) return undefined
            var timer = setTimeout(clear, ms)
            return function () {
              clearTimeout(timer)
            }
          },
          [value],
        )
      }

      /**
       * 輪詢一個唯讀 JSON 端點。
       *
       * 失敗時保留上一份成功資料（不要讓卡片在暫時錯誤時掉回「讀取中」）；
       * reload() 立即重抓。所有輪詢卡片共用這一份，避免各自複製
       * useState／useEffect／setInterval／aliveRef 而長出不同的錯誤處理。
       * 回傳 { data, error, loading, reload, setData }。
       */
      function usePolledJson(path, intervalMs) {
        var viewState = useState({ data: null, error: null, loading: true })
        var view = viewState[0]
        var setView = viewState[1]
        var nonceState = useState(0)
        var nonce = nonceState[0]
        var setNonce = nonceState[1]
        var aliveRef = useRef(true)

        useEffect(
          function () {
            aliveRef.current = true
            var load = function () {
              getJson(path)
                .then(function (next) {
                  if (!aliveRef.current) return
                  setView({ data: next, error: null, loading: false })
                })
                .catch(function (err) {
                  if (!aliveRef.current) return
                  setView(function (previous) {
                    return { data: previous.data, error: errorText(err), loading: false }
                  })
                })
            }
            load()
            var timer = setInterval(load, intervalMs)
            return function () {
              aliveRef.current = false
              clearInterval(timer)
            }
          },
          [path, intervalMs, nonce],
        )

        var reload = useCallback(function () {
          setNonce(function (value) {
            return value + 1
          })
        }, [])

        var setData = useCallback(function (next) {
          setView(function (previous) {
            return { data: next, error: previous.error, loading: false }
          })
        }, [])

        return {
          data: view.data,
          error: view.error,
          loading: view.loading,
          reload: reload,
          setData: setData,
        }
      }

      /* ------------------------------------------------------------ 狀態面板 */

      function StatusPanel(props) {
        var data = props.data
        var status = (data && data.status) || {}
        var token = (data && data.token) || { present: false }
        var key = (data && data.key) || {}
        var account = (data && data.account) || {}
        var gateway = (data && data.gateway) || {}
        var gatewayNames = { ready: '已驗證', checking: '驗證中', renewing: '續期中',
          login_required: '需要登入／確認 Duo', rejected: 'UM 拒絕登入', unreachable: '閘道暫時無法連線',
          asleep: '代理未執行', unknown: '尚未驗證' }

        var running = Boolean(status.running)
        var mode = status.alwaysOn ? '常駐' : '閒置關閉'
        var tokenValue = '沒有 token'
        var tokenTone = 'umpod_err'
        if (token.present) {
          if (typeof token.remainingMs === 'number') {
            var left = humanDuration(token.remainingMs)
            tokenValue = (token.expired ? '已過期 ' : '剩 ') + left
            tokenTone = token.expired ? 'umpod_err' : token.remainingMs < 30 * 60 * 1000 ? 'umpod_warn' : 'umpod_ok'
          } else {
            tokenValue = '存在（讀不到到期時間）'
            tokenTone = ''
          }
        }

        var keyValue = '未知'
        var keyTone = ''
        if (key.available === false) {
          keyValue = '宿主沒有 credentials 服務'
          keyTone = 'umpod_warn'
        } else if (key.configured) {
          keyValue = key.source ? '已設定（來源 ' + key.source + '）' : '已設定'
          keyTone = key.writable === false ? 'umpod_warn' : 'umpod_ok'
        } else {
          keyValue = '未設定'
          keyTone = 'umpod_warn'
        }

        var stats = status.stats || {}
        var statsValue = [
          '請求 ' + (stats.requests || 0),
          '喚醒 ' + (stats.wakes || 0),
          '冷啟 ' + (stats.coldStarts || 0),
          '閒置停 ' + (stats.idleStops || 0),
        ].join(' · ')

        return h(
          Card,
          {
            title: '狀態',
            note: '唯讀，每 ' + POLL_MS / 1000 + ' 秒自動更新一次。',
            aside: props.error ? h(Message, { text: props.error, tone: 'umpod_err' }) : null,
          },
          h(
            'div',
            { className: 'umpod_grid' },
            h(KV, { label: '代理', value: running ? '執行中' : '未執行', tone: running ? 'umpod_ok' : 'umpod_warn' }),
            h(KV, { label: '模式', value: mode }),
            h(KV, { label: '埠號', value: String(status.port || '—') }),
            h(KV, { label: 'PID', value: status.pid ? String(status.pid) : '—' }),
            h(KV, { label: '進行中請求', value: String(status.inFlightRequests || 0) }),
            h(KV, { label: 'Token', value: tokenValue, tone: tokenTone }),
            h(KV, { label: 'UM 閘道', value: gatewayNames[gateway.state] || '尚未驗證',
              tone: gateway.state === 'ready' ? 'umpod_ok' : 'umpod_warn' }),
            gateway.verifiedAt ? h(KV, { label: '最近驗證', value: humanTime(gateway.verifiedAt) }) : null,
            h(KV, { label: 'UM_GENAI_API_KEY', value: keyValue, tone: keyTone }),
            h(KV, {
              label: 'UM 帳號',
              value: account.configured ? '已儲存' : '未儲存',
              tone: account.configured ? 'umpod_ok' : 'umpod_warn',
            }),
            h(KV, { label: '累計', value: statsValue }),
            h(KV, {
              label: '最近一次錯誤',
              value: status.lastError ? String(status.lastError).slice(-160) : '無',
              tone: status.lastError ? 'umpod_err' : '',
            }),
          ),
          data && data.host && data.host.script && data.host.script.exists === false
            ? h(Message, {
                tone: 'umpod_err',
                text:
                  '找不到代理腳本：' + data.host.script.path +
                  ' —— 這個檔案不在外掛裡（UM 校內發放）。把它放到該路徑，或在「一般設定」把 script 指到它。',
              })
            : null,
          data && data.host
            ? h(
                'p',
                { className: 'umpod_cardNote umpod_mono', style: { marginTop: 12, marginBottom: 0 } },
                'UM 家目錄：' + data.host.home,
              )
            : null,
        )
      }

      /* -------------------------------------------------------- 登入與復原 */

      function RecoveryCard(props) {
        var data = props.data || {}
        var gateway = data.gateway || {}
        var session = gateway.session || {}
        var submit = useSubmit()
        var doneState = useState(null)
        var done = doneState[0]
        var setDone = doneState[1]
        var active = session.renewing === true || session.phase === 'renewing' || gateway.state === 'renewing'
        var needLogin = session.loginRequired === true || session.phase === 'login_required' ||
          gateway.state === 'login_required' || gateway.state === 'rejected'
        var duoTrust = data.duoTrust || null
        var duoExpiresMs =
          duoTrust && typeof duoTrust.expiresAt === 'number' && duoTrust.expiresAt > 0
            ? Math.round(duoTrust.expiresAt * 1000)
            : null
        var duoLeftMs = duoExpiresMs === null ? null : duoExpiresMs - Date.now()
        var duoExpiring = duoLeftMs !== null && duoLeftMs > 0 && duoLeftMs <= DUO_WARN_MS
        var duoExpired = duoLeftMs !== null && duoLeftMs <= 0
        var duoText
        var duoTrustMessage = null
        var reloginState = data.relogin && data.relogin.available ? data.relogin : null
        var reloginFresh = false
        if (reloginState && reloginState.updatedAt) {
          var reloginAge = Date.now() - reloginState.updatedAt * 1000
          reloginFresh = reloginAge >= 0 && reloginAge < 10 * 60 * 1000
        }
        var reloginMessage = null
        var reloginTone = 'umpod_warn'
        if (reloginFresh) {
          if (reloginState.phase === 'waiting') {
            reloginMessage =
              '已排隊接管：正在等背景復原讓出登入鎖（最多約 30 秒）…'
          } else if (reloginState.phase === 'running') {
            reloginMessage =
              '可見登入視窗已開啟；請在 Chrome 完成 UM 登入／Duo 核准。'
          } else if (reloginState.phase === 'failed' && (needLogin || active)) {
            var reloginErrorNames = {
              lock_timeout: '等背景讓出登入鎖逾時（30 秒）。',
              duo_timeout: 'Duo 未在時限內完成。',
              no_credentials: '尚未儲存 UM 帳密。',
              bad_credentials: 'UM 帳密被拒絕。',
              gateway_unavailable: 'UM 閘道暫時連不上。',
              token_rejected: '取得的新 token 被 UM 拒絕。',
              setup_missing: '找不到 um_opencode_setup.py。',
              sign_in_failed: '登入沒有完成。',
            }
            reloginMessage =
              '可見登入未完成：' +
              (reloginErrorNames[reloginState.error] || reloginState.error || '未知錯誤')
            reloginTone = 'umpod_err'
          }
        }
        if (!duoTrust || !duoTrust.available) {
          duoText = '尚未讀取（下次登入後更新）'
        } else if (duoExpiresMs === null) {
          duoText = '沒有信任紀錄'
          duoTrustMessage =
            '找不到 Duo「記住此裝置」的信任紀錄：下一次續期可能會停在 Duo 驗證，需要你在手機核准。按「立即開啟登入視窗」重新登入即可。'
        } else if (duoExpired) {
          duoText = '已過期：' + humanTime(duoExpiresMs)
          duoTrustMessage =
            'Duo「記住此裝置」已於 ' +
            humanTime(duoExpiresMs) +
            ' 到期。之後背景續期會停在 Duo，需按「立即開啟登入視窗」重新登入並在手機核准。'
        } else {
          duoText = '有效至 ' + humanTime(duoExpiresMs) + '（剩 ' + humanDuration(duoLeftMs) + '）'
          if (duoExpiring) {
            duoTrustMessage =
              'Duo「記住此裝置」將於 ' +
              humanTime(duoExpiresMs) +
              ' 到期（剩 ' +
              humanDuration(duoLeftMs) +
              '）。到期後背景續期會停在 Duo；請趁現在按「立即開啟登入視窗」重新登入以延長。'
          }
        }
        var headline = '尚未驗證'
        var tone = 'umpod_warn'
        if (active) {
          headline = '背景復原進行中'
          tone = 'umpod_warn'
        } else if (needLogin) {
          headline = '需要重新登入／核准 Duo'
          tone = 'umpod_err'
        } else if (gateway.state === 'ready') {
          headline = '登入有效'
          tone = 'umpod_ok'
        } else if (gateway.state === 'unreachable') {
          headline = 'UM 閘道暫時無法連線'
        }
        var ownerNames = { proxy: '代理背景復原', scheduled: '排程看門狗', manual: '可見登入視窗', external: '其他程序' }
        var relogin = function () {
          submit.run(
            function () {
              return postJson('/relogin', {})
            },
            function (result) {
              var message
              if (result && result.started === false) message = '未能開啟登入視窗。'
              else if (result && result.queued) {
                message =
                  '已排隊接管：正在請背景復原讓出登入鎖，稍後會自動打開可見登入視窗，請留意螢幕。'
              } else message = '已開啟登入視窗，請在彈出的 Chrome 完成 UM 驗證與 Duo 核准。'
              setDone(message + ' 登入成功後這個卡片會自動更新。')
              if (props.onSaved) props.onSaved()
            },
          )
        }
        return h(
          Card,
          {
            title: '登入與自動復原',
            note: '登入失效時，代理會在背景復原；DSH 每 3 秒重試一次，約 3 分鐘窗口。',
            aside: h(Message, { text: headline, tone: tone }),
          },
          h(
            'div',
            { className: 'umpod_grid' },
            h(KV, { label: '階段', value: active ? 'renewing' : needLogin ? 'login_required' : (gateway.state || '—') }),
            active ? h(KV, { label: '目前由誰處理', value: ownerNames[session.owner] || session.owner || '背景復原' }) : null,
            active ? h(KV, { label: '本次嘗試次數', value: String(session.attempt || 0) }) : null,
            active && session.deadlineAt ? h(KV, { label: '本次復原截止', value: humanTime(session.deadlineAt) }) : null,
            session.nextAttemptAt ? h(KV, { label: '下次背景重試', value: humanTime(session.nextAttemptAt) }) : null,
            session.lastError ? h(KV, { label: '最近一次錯誤', value: String(session.lastError) }) : null,
            h(KV, {
              label: 'Duo 記住此裝置',
              value: duoText,
              tone: duoExpired || duoExpiring ? 'umpod_warn' : '',
            }),
          ),
          active
            ? h(Message, {
                text: 'DSH 正在每 3 秒重試。若是第一次要求，請查看手機上的 Duo 核准提示；核准後下一個重試會自動接上，不需要重送訊息。如果背景一直沒有結果，可按下面的按鈕接管並立即開啟可見登入視窗。',
                tone: 'umpod_warn',
              })
            : null,
          needLogin && !active
            ? h(Message, {
                text: '背景登入沒有完成（可能是 Duo 未核准、網路或憑證問題）。可按下方按鈕開啟可見登入視窗；完成後 token 會立即更新，不用重啟 DSH。',
                tone: 'umpod_warn',
              })
            : null,
          duoTrustMessage ? h(Message, { text: duoTrustMessage, tone: 'umpod_warn' }) : null,
          reloginMessage ? h(Message, { text: reloginMessage, tone: reloginTone }) : null,
          h(
            'div',
            { className: 'umpod_actions' },
            h(
              'button',
              { className: 'umpod_btn', type: 'button', disabled: submit.busy, onClick: relogin },
              submit.busy ? '開啟中…' : active ? '接管並立即開啟登入視窗' : '立即開啟登入視窗',
            ),
            active
              ? h('span', { className: 'umpod_hint' }, '背景復原進行中。按一下會請它讓出登入鎖，立刻改開可見登入視窗。')
              : null,
            h(Message, { text: submit.error, tone: 'umpod_err' }),
            h(Message, { text: done, tone: 'umpod_ok' }),
          ),
        )
      }

      /* -------------------------------------------------------------- 一般設定 */

      function draftFrom(current, fields) {
        var draft = {}
        for (var i = 0; i < fields.length; i += 1) {
          var field = fields[i]
          var value = current ? current[field.key] : undefined
          if (field.kind === 'boolean') draft[field.key] = value === true
          else draft[field.key] = value === undefined || value === null ? '' : String(value)
        }
        return draft
      }

      function comparable(field, value) {
        if (field.kind === 'boolean') return value === true ? 'true' : 'false'
        return value === undefined || value === null ? '' : String(value)
      }

      function SettingsCard(props) {
        var settings = props.settings
        var fields = settings.fields || []
        var current = settings.current || {}

        var draftState = useState(function () {
          return draftFrom(current, fields)
        })
        var draft = draftState[0]
        var setDraft = draftState[1]
        var dirtyState = useState(false)
        var dirty = dirtyState[0]
        var setDirty = dirtyState[1]
        var savedState = useState(null)
        var saved = savedState[0]
        var setSaved = savedState[1]
        var submit = useSubmit()

        var signature = JSON.stringify(current)
        var hydratedRef = useRef('')
        useEffect(
          function () {
            if (!hydratedRef.current) hydratedRef.current = signature
            if (dirty) return
            // 宿主送來新的有效值（例如熱重載完成）才覆蓋草稿
            if (hydratedRef.current === signature) return
            hydratedRef.current = signature
            setDraft(draftFrom(current, fields))
          },
          [signature, dirty],
        )

        useAutoClear(saved, function () { setSaved(null) }, MESSAGE_MS)

        var update = function (key, value) {
          setDraft(function (previous) {
            var next = {}
            for (var name in previous) {
              if (Object.prototype.hasOwnProperty.call(previous, name)) next[name] = previous[name]
            }
            next[key] = value
            return next
          })
          setDirty(true)
          setSaved(null)
        }

        var save = function () {
          var patch = {}
          var count = 0
          for (var i = 0; i < fields.length; i += 1) {
            var field = fields[i]
            if (comparable(field, draft[field.key]) === comparable(field, current[field.key])) continue
            patch[field.key] =
              field.kind === 'boolean' ? draft[field.key] === true : String(draft[field.key] == null ? '' : draft[field.key]).trim()
            count += 1
          }
          if (count === 0) {
            setSaved('沒有變更')
            return
          }
          submit.run(
            function () {
              return postJson('/settings', { values: patch })
            },
            function () {
              setDirty(false)
              setSaved('已儲存 ' + count + ' 項，插件正在重載…')
              if (props.onSaved) props.onSaved()
            },
          )
        }

        var reset = function () {
          setDraft(draftFrom(current, fields))
          setDirty(false)
          setSaved(null)
          submit.setError(null)
        }

        var rows = fields.map(function (field) {
          var id = 'umpod-f-' + field.key
          var value = draft[field.key]
          var overridden = (settings.overridden || []).indexOf(field.key) >= 0
          var control
          if (field.kind === 'boolean') {
            control = h(
              'label',
              { className: 'umpod_checkRow', htmlFor: id },
              h('input', {
                id: id,
                type: 'checkbox',
                checked: value === true,
                onChange: function (event) {
                  update(field.key, event.target.checked)
                },
              }),
              h('span', { className: 'umpod_hint' }, value === true ? '開啟' : '關閉'),
            )
          } else {
            control = h('input', {
              id: id,
              className: 'umpod_input',
              type: field.kind === 'integer' ? 'number' : 'text',
              inputMode: field.kind === 'integer' ? 'numeric' : undefined,
              min: field.min,
              max: field.max,
              value: value,
              spellCheck: false,
              autoComplete: 'off',
              onChange: function (event) {
                update(field.key, event.target.value)
              },
            })
          }
          return h(
            'div',
            { className: 'umpod_field', key: field.key },
            h(
              'label',
              { className: 'umpod_label', htmlFor: id },
              field.label,
              overridden ? h('span', { className: 'umpod_hint' }, '（已自訂）') : null,
            ),
            control,
            field.hint ? h('span', { className: 'umpod_hint' }, field.hint) : null,
          )
        })

        return h(
          Card,
          {
            title: '一般設定',
            note: '存檔會寫進 profile 的 cordis.patch.yml，再由 DSH 熱重載；不需要重開。留白＝移除該項覆寫、回到預設值。',
            aside: dirty ? h(Message, { text: '有未儲存的變更', tone: 'umpod_warn' }) : null,
          },
          rows,
          h(
            'div',
            { className: 'umpod_actions' },
            h(
              'button',
              { className: 'umpod_btn', type: 'button', disabled: submit.busy, onClick: save },
              submit.busy ? '儲存中…' : '儲存設定',
            ),
            h(
              'button',
              { className: 'umpod_btn umpod_btnGhost', type: 'button', disabled: submit.busy || !dirty, onClick: reset },
              '還原',
            ),
            h(Message, { text: submit.error, tone: 'umpod_err' }),
            h(Message, { text: saved, tone: 'umpod_ok' }),
          ),
        )
      }

      /* ---------------------------------------------------------------- 帳密 */

      function AccountCard(props) {
        var account = (props.data && props.data.account) || {}
        var usernameState = useState('')
        var username = usernameState[0]
        var setUsername = usernameState[1]
        var passwordState = useState('')
        var password = passwordState[0]
        var setPassword = passwordState[1]
        var savedState = useState(null)
        var saved = savedState[0]
        var setSaved = savedState[1]
        var submit = useSubmit()

        useAutoClear(saved, function () { setSaved(null) }, MESSAGE_MS)

        var save = function () {
          submit.run(
            function () {
              return postJson('/account', { username: username, password: password })
            },
            function () {
              setUsername('')
              setPassword('')
              setSaved('已交給 UM 工具加密存檔')
              if (props.onSaved) props.onSaved()
            },
          )
        }

        var ready = username.trim() !== '' && password !== ''

        return h(
          Card,
          {
            title: 'UM 帳號',
            note:
              'UM 網頁版的登入帳密。只經由 stdin 交給 um_opencode_setup.py，由它以 Windows DPAPI 加密存進 credentials.dat；DSH 不保存、不回讀、不寫進日誌。',
            aside: h(Message, {
              text: account.configured ? '已儲存' : '未儲存',
              tone: account.configured ? 'umpod_ok' : 'umpod_warn',
            }),
          },
          h(
            'div',
            { className: 'umpod_field' },
            h('label', { className: 'umpod_label', htmlFor: 'umpod-account-user' }, '帳號'),
            h('input', {
              id: 'umpod-account-user',
              className: 'umpod_input',
              type: 'text',
              value: username,
              spellCheck: false,
              autoComplete: 'username',
              onChange: function (event) {
                setUsername(event.target.value)
                setSaved(null)
              },
            }),
          ),
          h(
            'div',
            { className: 'umpod_field' },
            h('label', { className: 'umpod_label', htmlFor: 'umpod-account-pass' }, '密碼'),
            h('input', {
              id: 'umpod-account-pass',
              className: 'umpod_input',
              type: 'password',
              value: password,
              autoComplete: 'current-password',
              onChange: function (event) {
                setPassword(event.target.value)
                setSaved(null)
              },
            }),
            h(
              'span',
              { className: 'umpod_hint' },
              '續期會在背景執行。若 UM 要求 Duo，請在手機核准，或在需要時自行開啟 UM 登入。',
            ),
          ),
          h(
            'div',
            { className: 'umpod_actions' },
            h(
              'button',
              { className: 'umpod_btn', type: 'button', disabled: submit.busy || !ready, onClick: save },
              submit.busy ? '送出中…' : '儲存帳密',
            ),
            h(Message, { text: submit.error, tone: 'umpod_err' }),
            h(Message, { text: saved, tone: 'umpod_ok' }),
          ),
        )
      }

      /* -------------------------------------------------------------- 金鑰 */

      function KeyCard(props) {
        var key = (props.data && props.data.key) || {}
        var valueState = useState('')
        var value = valueState[0]
        var setValue = valueState[1]
        var savedState = useState(null)
        var saved = savedState[0]
        var setSaved = savedState[1]
        var submit = useSubmit()

        useAutoClear(saved, function () { setSaved(null) }, MESSAGE_MS)

        var unavailable = key.available === false
        var readonly = key.writable === false
        var disabled = unavailable || readonly || submit.busy

        var save = function (useLocalKey) {
          submit.run(
            function () {
              return postJson('/api-key', useLocalKey === true ? { useLocalKey: true } : { value: value.trim() })
            },
            function () {
              setValue('')
              setSaved('已更新')
              if (props.onSaved) props.onSaved()
            },
          )
        }

        var stateText = '未設定'
        var stateTone = 'umpod_warn'
        if (unavailable) {
          stateText = '無此服務'
          stateTone = 'umpod_err'
        } else if (key.configured) {
          stateText = '已設定'
          stateTone = 'umpod_ok'
        }

        return h(
          Card,
          {
            title: '代理金鑰（' + (key.ref || 'UM_GENAI_API_KEY') + '）',
            note:
              '請將本機代理金鑰同步到 DSH 憑證庫。也可以貼上金鑰，外掛會先確認兩邊一致。',
            aside: h(Message, { text: stateText, tone: stateTone }),
          },
          h(
            'div',
            { className: 'umpod_field' },
            h('label', { className: 'umpod_label', htmlFor: 'umpod-api-key' }, '新金鑰'),
            h('input', {
              id: 'umpod-api-key',
              className: 'umpod_input umpod_mono',
              type: 'password',
              value: value,
              spellCheck: false,
              autoComplete: 'off',
              disabled: disabled,
              placeholder: readonly ? '由啟動環境的環境變數提供，唯讀' : unavailable ? '宿主沒有 credentials 服務' : '貼上新的金鑰',
              onChange: function (event) {
                setValue(event.target.value)
                setSaved(null)
              },
            }),
            h(
              'span',
              { className: 'umpod_hint' },
              readonly
                ? '這把金鑰是啟動 DSH 時由環境變數帶進來的，在這裡寫不進去；要換得先清掉那個環境變數。'
                : '「使用本機代理金鑰」會直接讀取本機檔案，瀏覽器無須接觸金鑰。',
            ),
          ),
          h(
            'div',
            { className: 'umpod_actions' },
            h(
              'button',
              { className: 'umpod_btn', type: 'button', disabled: disabled || value.trim() === '', onClick: save },
              submit.busy ? '送出中…' : '更新金鑰',
            ),
            h(
              'button',
              { className: 'umpod_btn', type: 'button', disabled: disabled, onClick: function () { save(true) } },
              '使用本機代理金鑰',
            ),
            h(Message, { text: submit.error, tone: 'umpod_err' }),
            h(Message, { text: saved, tone: 'umpod_ok' }),
          ),
        )
      }

      /* ---------------------------------------------------------------- 用量 */

      function UsageCard(props) {
        var polled = usePolledJson('/usage', USAGE_POLL_MS)
        var data = polled.data
        var error = polled.error

        if (!data) {
          return h(Card, { title: '用量' }, h('span', { className: 'umpod_hint' }, error ? error : '讀取中…'))
        }

        var tokens = data.tokens || {}
        var totals = tokens.totals || {}
        var models = tokens.models || []
        var days = tokens.byDay || []
        var requests = data.requests || {}
        var logTotals = requests.totals || {}
        var byDay = requests.byDay || {}
        var today = byDay[todayKey()] || { requests: 0, chat: 0, failed: 0 }
        var week = sumDays(byDay, 7)

        var modelRows = [h(
          'div',
          { className: 'umpod_tr', key: 'model-head' },
          h('span', { className: 'umpod_th' }, '模型'),
          h('span', { className: 'umpod_th umpod_num' }, '請求'),
          h('span', { className: 'umpod_th umpod_num' }, 'tokens'),
        )].concat(
          models.map(function (item) {
            return h(
              'div',
              { className: 'umpod_tr', key: item.model },
              h('span', { className: 'umpod_mono' }, item.model),
              h('span', { className: 'umpod_num' }, humanCount(item.requests)),
              h('span', { className: 'umpod_num' }, humanCount(item.total)),
            )
          }),
        )

        var dayRows = [h(
          'div',
          { className: 'umpod_tr', key: 'day-head' },
          h('span', { className: 'umpod_th' }, '日期'),
          h('span', { className: 'umpod_th umpod_num' }, '請求'),
          h('span', { className: 'umpod_th umpod_num' }, 'tokens'),
        )].concat(
          days.map(function (item) {
            return h(
              'div',
              { className: 'umpod_tr', key: item.day },
              h('span', { className: 'umpod_mono' }, item.day),
              h('span', { className: 'umpod_num' }, humanCount(item.requests)),
              h('span', { className: 'umpod_num' }, humanCount(item.total)),
            )
          }),
        )

        return h(
          Card,
          {
            title: '用量',
            note:
              'token 由外掛從串流擷取（安裝後才開始累積）；請求次數掃 proxy.log（可回填歷史）。每 ' +
              USAGE_POLL_MS / 1000 +
              ' 秒更新。',
            aside: error ? h(Message, { text: error, tone: 'umpod_err' }) : null,
          },
          h(
            'div',
            { className: 'umpod_grid' },
            h(KV, { label: '總請求', value: humanCount(totals.requests) }),
            h(KV, { label: '成功', value: humanCount(Math.max(0, (totals.requests || 0) - (totals.failed || 0) - (totals.cancelled || 0))) }),
            h(KV, { label: '取消', value: humanCount(totals.cancelled) }),
            h(KV, { label: 'Prompt tokens', value: humanCount(totals.prompt) }),
            h(KV, { label: '其中快取命中', value: humanCount(totals.cache) }),
            h(KV, { label: 'Completion tokens', value: humanCount(totals.completion) }),
            h(KV, { label: '合計 tokens', value: humanCount(totals.total) }),
            h(KV, {
              label: '失敗',
              value: humanCount(totals.failed),
              tone: (totals.failed || 0) > 0 ? 'umpod_warn' : '',
            }),
          ),
          tokens.hasUsage
            ? null
            : h(
                'p',
                { className: 'umpod_hint', style: { marginTop: 8, marginBottom: 0 } },
                'provider 還沒回報 usage（或還沒有新請求）——token 統計從第一次帶 usage 的串流開始。',
              ),
          models.length ? h('div', { className: 'umpod_table' }, modelRows) : null,
          days.length ? h('div', { className: 'umpod_sub' }, '最近 7 天') : null,
          days.length ? h('div', { className: 'umpod_table' }, dayRows) : null,
          h('div', { className: 'umpod_sub' }, '請求次數（proxy.log）'),
          requests.available
            ? h(
                'div',
                { className: 'umpod_grid' },
                h(KV, { label: '今日', value: humanCount(today.chat) + ' chat / ' + humanCount(today.requests) }),
                h(KV, { label: '近 7 天', value: humanCount(week.chat) + ' chat / ' + humanCount(week.requests) }),
                h(KV, {
                  label: '全部',
                  value: humanCount(logTotals.chat) + ' chat / ' + humanCount(logTotals.requests),
                }),
                h(KV, {
                  label: '失敗',
                  value: humanCount(logTotals.failed),
                  tone: (logTotals.failed || 0) > 0 ? 'umpod_warn' : '',
                }),
              )
            : h('span', { className: 'umpod_hint' }, '看門狗還沒掃過 proxy.log（每 5 分鐘一次）。'),
        )
      }

      /* ---------------------------------------------------------------- 日誌 */

      function LogsCard(props) {
        var polled = usePolledJson('/logs', LOGS_POLL_MS)
        var data = polled.data
        var setData = polled.setData
        var error = polled.error
        var submit = useSubmit()
        var doneState = useState(null)
        var done = doneState[0]
        var setDone = doneState[1]
        useAutoClear(done, function () { setDone(null) }, MESSAGE_MS)

        var clean = function () {
          submit.run(function () {
            return postJson('/logs/rotate', {})
          }).then(function (result) {
            if (!result) return
            // 清理的回應就是一份新快照，但沒有 available 欄位；補上才不會
            // 讓卡片在清理成功後又顯示「看門狗還沒留下快照」。
            setData(Object.assign({ available: true }, result))
            setDone('已清理')
          })
        }

        var files = (data && data.files) || []
        var renewal = (data && data.renewal) || {}
        var problems = (data && data.problems) || []
        var maxBytes = (data && data.maxBytes) || 8 * 1024 * 1024
        var backups = (data && data.backups) || 3
        // 快照凍住 = 看門狗沒在跑。這是唯一「檢查器自己停擺」的訊號，
        // 因為停擺時檔案裡仍然寫著「沒有問題」。
        var staleText = null
        if (data && data.available && data.stale) {
          staleText =
            data.ageSeconds === null
              ? '快照沒有時間戳，無法確認看門狗還在跑。'
              : '快照已 ' +
                Math.max(1, Math.round(data.ageSeconds / 60)) +
                ' 分鐘未更新（看門狗每 5 分鐘跑一次），續期檢查可能停擺了。'
        }

        var body
        if (!data) {
          body = h('span', { className: 'umpod_hint' }, error ? error : '讀取中…')
        } else if (!data.available) {
          body = h(
            'span',
            { className: 'umpod_hint' },
            '看門狗還沒留下快照（每 5 分鐘跑一次）；按「立即清理」可以現在產生。',
          )
        } else {
          body = h(
            React.Fragment,
            null,
            h(
              'div',
              { className: 'umpod_grid' },
              files.map(function (file) {
                // 選配檔案（plugin.log）不存在是正常的：代表還沒發生過警告。
                var parts = [file.exists ? humanBytes(file.bytes) : file.optional ? '還沒有警告' : '不存在']
                if (file.exists) parts.push((file.backups || 0) + ' 份備份')
                if (file.modifiedAt) parts.push(humanTime(file.modifiedAt * 1000))
                return h(KV, {
                  key: file.name,
                  label: file.label || file.name,
                  value: parts.join(' · '),
                  tone: file.exists || file.optional ? '' : 'umpod_warn',
                })
              }),
            ),
            h(
              'div',
              { className: 'umpod_grid' },
              h(KV, {
                label: '上次成功續期',
                value: renewal.lastSuccessAt ? humanTime(renewal.lastSuccessAt * 1000) : '沒有紀錄',
                tone: renewal.lastSuccessAt ? '' : 'umpod_warn',
              }),
              h(KV, {
                label: '24 小時失敗',
                value: String(renewal.failures24h || 0) + ' 次',
                tone: (renewal.failures24h || 0) > 0 ? 'umpod_warn' : 'umpod_ok',
              }),
              h(KV, {
                label: '快照時間',
                value: data.checkedAt ? humanTime(data.checkedAt * 1000) : '沒有紀錄',
                tone: data.stale ? 'umpod_warn' : '',
              }),
            ),
            staleText ? h(Message, { text: staleText, tone: 'umpod_warn' }) : null,
            renewal.lastFailure
              ? h('p', { className: 'umpod_hint umpod_mono' }, renewal.lastFailure)
              : null,
            problems.length
              ? h(
                  'div',
                  { className: 'umpod_problems' },
                  problems.map(function (problem, index) {
                    return h(Message, {
                      key: index,
                      text: problem.detail,
                      tone: problem.level === 'err' ? 'umpod_err' : 'umpod_warn',
                    })
                  }),
                )
              : h(Message, { text: '沒有發現問題', tone: 'umpod_ok' }),
          )
        }

        return h(
          Card,
          {
            title: '日誌',
            note:
              '每 ' +
              LOGS_POLL_MS / 1000 +
              ' 秒更新；超過 ' +
              humanBytes(maxBytes) +
              ' 自動輪替，保留 ' +
              backups +
              ' 份備份。',
            aside: error ? h(Message, { text: error, tone: 'umpod_err' }) : null,
          },
          body,
          h(
            'div',
            { className: 'umpod_actions' },
            h(
              'button',
              { className: 'umpod_btn umpod_btnGhost', type: 'button', disabled: submit.busy, onClick: clean },
              submit.busy ? '清理中…' : '立即清理',
            ),
            h(Message, { text: submit.error, tone: 'umpod_err' }),
            h(Message, { text: done, tone: 'umpod_ok' }),
          ),
        )
      }

      /* ------------------------------------------------------- 模型／provider */

      function ProviderCard(props) {
        var provider = (props.data && props.data.provider) || {}
        var doneState = useState(null)
        var done = doneState[0]
        var setDone = doneState[1]
        var submit = useSubmit()

        useAutoClear(done, function () { setDone(null) }, MESSAGE_MS)

        var configured = provider.configured === true
        var hasModels = Number(provider.models) > 0
        var noEntry = provider.entry === false
        var retry = provider.retry || {}
        var retryText = '未設定'
        var retryTone = 'umpod_warn'
        if (retry.intervalMs && retry.maxRetries != null) {
          retryText = '每 ' + Math.round(retry.intervalMs / 1000) + ' 秒 · 重試 ' + retry.maxRetries +
            ' 次（約 ' + Math.round((retry.windowMs || 0) / 60000) + ' 分鐘）'
          retryTone = retry.upgradeRequired ? 'umpod_warn' : 'umpod_ok'
        } else if (retry.upgradeRequired) {
          retryText = '舊版政策（約 5 秒 × 2 次，待升級）'
          retryTone = 'umpod_warn'
        } else if (configured && !retry.upgradeRequired) {
          retryText = '自訂值（不自動改寫）'
          retryTone = ''
        }
        var idleMinutesText = provider.streamIdleTimeoutMs
          ? Math.round(provider.streamIdleTimeoutMs / 60000) + ' 分鐘閒置'
          : '—'
        var requestTimeoutText = provider.timeoutMs
          ? Math.round(provider.timeoutMs / 60000) + ' 分鐘總計'
          : '—'

        var stateText = '未建立'
        var stateTone = 'umpod_warn'
        if (configured && hasModels) {
          stateText = '已建立 · ' + provider.models + ' 個模型'
          stateTone = 'umpod_ok'
        } else if (configured) {
          stateText = '已建立 · 沒有模型清單'
          stateTone = 'umpod_warn'
        }

        var create = function () {
          submit.run(
            function () {
              return postJson('/provider', {})
            },
            function (result) {
              var text = result && result.created ? '已建立 um-genai provider' : '已同步模型清單'
              setDone(text + '，共 ' + (Number(result && result.models && result.models.count) || 0) + ' 個模型。')
              if (props.onSaved) props.onSaved()
            },
          )
        }

        var label = '建立 um-genai provider'
        if (configured) label = hasModels ? '重新同步模型清單' : '補上模型清單'

        return h(
          Card,
          {
            title: '模型選單（um-genai provider）',
            note:
              '先從 UM 取得有效的模型清單，再更新 DSH 的 um-genai provider 與連線政策。',
            aside: h(Message, { text: stateText, tone: stateTone }),
          },
          h(
            'div',
            { className: 'umpod_field' },
            h(
              'span',
              { className: 'umpod_hint' },
              noEntry
                ? '找不到 llm-pi-ai 條目 —— 這個 DSH 版本可能沒有內建它，模型選單無法由外掛補上。'
                : configured
                  ? '同步會更新模型 ID、名稱、限制與輸入能力；缺少的重試政策與逾時設定也會一併補上，自訂值保留。'
                  : '還沒建立。按下去會寫入 provider、模型清單、每 3 秒重試 × 60 次，以及 30 分鐘閒置／60 分鐘請求逾時。',
            ),
          ),
          h(
            'div',
            { className: 'umpod_grid' },
            h(KV, { label: '自動重試', value: retryText, tone: retryTone }),
            h(KV, { label: '串流閒置上限', value: idleMinutesText }),
            h(KV, { label: '單次請求上限', value: requestTimeoutText }),
          ),
          retry.upgradeRequired
            ? h(Message, {
                text: 'provider 仍是舊版重試政策（約 5 秒、2 次），DSH 端尚未套用每 3 秒 × 3 分鐘；下次 DSH 啟動會自動升級，或按下方按鈕立即同步。',
                tone: 'umpod_warn',
              })
            : null,
          configured && provider.timeoutMs && provider.streamIdleTimeoutMs &&
            provider.timeoutMs < provider.streamIdleTimeoutMs
            ? h(Message, { text: '單次請求上限小於串流閒置上限，長推理可能先被請求逾時中斷。', tone: 'umpod_warn' })
            : null,
          configured && !retry.upgradeRequired && !retry.intervalMs
            ? h(Message, { text: '目前是自訂重試政策，外掛不會覆寫；若要回到建議值，請在 provider 設定清除 retryPolicy 後再同步。', tone: 'umpod_warn' })
            : null,
          provider.portMismatch ? h(Message, { text: 'provider 網址與目前代理埠號不一致。', tone: 'umpod_warn' }) : null,
          provider.reloadRequired ? h(Message, { text: '模型清單已寫入，DSH 尚未載入最新內容。', tone: 'umpod_warn' }) : null,
          provider.sync && provider.sync.state === 'failed'
            ? h(Message, { text: '最近一次排程同步失敗：' + (provider.sync.reason || '未知原因'), tone: 'umpod_warn' })
            : null,
          h(
            'div',
            { className: 'umpod_actions' },
            h(
              'button',
              { className: 'umpod_btn', type: 'button', disabled: noEntry || submit.busy, onClick: create },
              submit.busy ? '處理中…' : label,
            ),
            h(Message, { text: submit.error, tone: 'umpod_err' }),
            h(Message, { text: done, tone: 'umpod_ok' }),
          ),
        )
      }

      /* ----------------------------------------------------------- 背景排程 */

      function ScheduleCard(props) {
        var schedules = props.data && props.data.schedules
        var submit = useSubmit()
        var doneState = useState(null)
        var done = doneState[0]
        var setDone = doneState[1]
        var labels = {
          created: '已建立',
          updated: '已更新',
          noop: '正常',
          present: '存在',
          removed: '已移除',
          absent: '未安裝',
          disabled_by_user: '已被你停用',
          conflict_external: '同名排程非本外掛建立',
          owned_by_other_install: '由另一個安裝管理',
          update_required: '需要更新',
          missing: '尚未建立',
          failed: '失敗',
        }
        var run = function (kind) {
          submit.run(
            function () {
              return postJson('/schedules/' + kind, {})
            },
            function (result) {
              var data = (result && result.schedules) || {}
              setDone(kind === 'remove'
                ? '已處理移除（只會刪除外掛自己建立的排程）。'
                : (data.ok ? '背景排程已就緒。' : '檢查完成，請看下方狀態。'))
              if (props.onSaved) props.onSaved()
            },
          )
        }
        var tasks = (schedules && schedules.tasks) || []
        var stateText = '尚未檢查'
        var stateTone = 'umpod_warn'
        if (schedules) {
          if (schedules.state === 'ok') {
            stateText = '正常'
            stateTone = 'umpod_ok'
          } else if (schedules.state === 'unsupported_platform') {
            stateText = '僅支援 Windows'
            stateTone = ''
          } else if (schedules.state === 'attention') {
            stateText = '需要處理'
            stateTone = 'umpod_warn'
          } else {
            stateText = '設定失敗'
            stateTone = 'umpod_err'
          }
        }
        return h(
          Card,
          {
            title: '背景排程',
            note: 'Windows 工作排程器：續期看門狗每 5 分鐘、模型同步每 30 分鐘。開啟「自動管理背景排程」時，DSH 啟動會在背景確保它們存在。',
            aside: h(Message, { text: stateText, tone: stateTone }),
          },
          tasks.length
            ? h(
                'div',
                { className: 'umpod_grid' },
                tasks.map(function (task) {
                  var label = labels[task.status] || String(task.status || '未知')
                  if (task.lastResult !== null && task.lastResult !== undefined && task.lastResult !== 0 &&
                      (task.status === 'present' || task.status === 'noop')) {
                    label += '（上次結果 ' + task.lastResult + '）'
                  }
                  return h(KV, {
                    key: task.id || task.name,
                    label: task.name || task.id,
                    value: label,
                    tone: ['present', 'noop', 'created', 'updated', 'removed', 'absent'].includes(task.status)
                      ? 'umpod_ok'
                      : 'umpod_warn',
                  })
                }),
              )
            : h('p', { className: 'umpod_hint' },
                schedules && schedules.state === 'unsupported_platform'
                  ? '這個平台沒有 Windows Task Scheduler；DSH 開著時仍由行程內看門狗自動補位。'
                  : '還沒有排程狀態。按「建立／修復排程」或重啟 DSH 讓外掛自動檢查。'),
          schedules && schedules.error && schedules.error.message
            ? h(Message, { text: '排程檢查失敗：' + schedules.error.message, tone: 'umpod_err' })
            : null,
          tasks.filter(function (task) { return task.error && task.error.message }).map(function (task, index) {
            return h(Message, {
              key: index,
              text: (task.name || task.id) + '：' + task.error.message,
              tone: 'umpod_warn',
            })
          }),
          h(
            'div',
            { className: 'umpod_actions' },
            h(
              'button',
              { className: 'umpod_btn', type: 'button', disabled: submit.busy, onClick: function () { run('ensure') } },
              submit.busy ? '處理中…' : '建立／修復排程',
            ),
            h(
              'button',
              { className: 'umpod_btn umpod_btnGhost', type: 'button', disabled: submit.busy, onClick: function () { run('remove') } },
              '移除外掛建立的排程',
            ),
            h(Message, { text: submit.error, tone: 'umpod_err' }),
            h(Message, { text: done, tone: 'umpod_ok' }),
          ),
        )
      }

      /* ---------------------------------------------------------------- 分頁 */

      function Section(props) {
        var polled = usePolledJson('/status', POLL_MS)
        var data = polled.data
        var error = polled.error
        var loading = polled.loading
        var reload = polled.reload

        var body
        if (loading && !data) {
          body = h(Card, { title: '狀態' }, h('span', { className: 'umpod_hint' }, '讀取中…'))
        } else if (!data) {
          body = h(
            Card,
            { title: '無法讀取狀態' },
            h(Message, { text: error || '宿主沒有回應', tone: 'umpod_err' }),
            h(
              'div',
              { className: 'umpod_actions' },
              h('button', { className: 'umpod_btn', type: 'button', onClick: reload }, '重試'),
            ),
          )
        } else {
          body = h(
            React.Fragment,
            null,
            h(StatusPanel, { data: data, error: error }),
            h(RecoveryCard, { data: data, onSaved: reload }),
            h(ProviderCard, { data: data, onSaved: reload }),
            h(ScheduleCard, { data: data, onSaved: reload }),
            h(SettingsCard, { settings: data.settings || {}, onSaved: reload }),
            h(AccountCard, { data: data, onSaved: reload }),
            h(KeyCard, { data: data, onSaved: reload }),
            h(UsageCard, null),
            h(LogsCard, null),
          )
        }

        return h(
          'div',
          { className: 'umpod_section' },
          h('h2', { className: 'umpod_title' }, 'UM 代理'),
          h(
            'p',
            { className: 'umpod_lead' },
            '本機的 UM 反向代理：DSH 的 um-genai provider 經它轉發。這裡可以看狀態、調整啟動參數、以及補上登入需要的帳密。',
          ),
          body,
        )
      }

      /* ----------------------------------------------------------- 錯誤邊界 */

      function ErrorBoundary(props) {
        var state = useState(null)
        var error = state[0]
        var setError = state[1]
        if (error) {
          return h(
            'div',
            { className: 'umpod_section' },
            h('h2', { className: 'umpod_title' }, 'UM 代理'),
            h(Card, { title: '設定頁發生錯誤' }, h(Message, { text: errorText(error), tone: 'umpod_err' })),
          )
        }
        return h(ErrorBoundaryInner, { onError: setError }, props.children)
      }

      function ErrorBoundaryInner(props) {
        try {
          return props.children
        } catch (err) {
          props.onError(err)
          return null
        }
      }

      /* -------------------------------------------------------------- 掛載 */

      function apply(ctx) {
        if (typeof ctx.effect === 'function') ctx.effect(injectCss)
        ctx.slots.inject('settings.section', function () {
          return ctx.slots.register(
            {
              name: 'settings.section',
              id: 'um-proxy-ondemand',
              order: 48,
              label: function () {
                return 'UM 代理'
              },
            },
            function (slotProps) {
              return h(ErrorBoundary, null, h(Section, slotProps || {}))
            },
          )
        })
      }

      module.exports = {
        name: 'dsh-um-proxy-ondemand',
        inject: ['slots'],
        apply: apply,
      }
      return module.exports
    },
  })
})()
