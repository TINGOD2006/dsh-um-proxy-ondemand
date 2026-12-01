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

      /* ------------------------------------------------------------ 狀態面板 */

      function StatusPanel(props) {
        var data = props.data
        var status = (data && data.status) || {}
        var token = (data && data.token) || { present: false }
        var key = (data && data.key) || {}
        var account = (data && data.account) || {}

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

        useEffect(
          function () {
            if (!saved) return undefined
            var timer = setTimeout(function () {
              setSaved(null)
            }, MESSAGE_MS)
            return function () {
              clearTimeout(timer)
            }
          },
          [saved],
        )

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

        useEffect(
          function () {
            if (!saved) return undefined
            var timer = setTimeout(function () {
              setSaved(null)
            }, MESSAGE_MS)
            return function () {
              clearTimeout(timer)
            }
          },
          [saved],
        )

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
              '存好之後，續期腳本在 token 過期時才有辦法自動登入；需要 2FA 的帳號仍會跳出登入視窗請你確認。',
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

        useEffect(
          function () {
            if (!saved) return undefined
            var timer = setTimeout(function () {
              setSaved(null)
            }, MESSAGE_MS)
            return function () {
              clearTimeout(timer)
            }
          },
          [saved],
        )

        var unavailable = key.available === false
        var readonly = key.writable === false
        var disabled = unavailable || readonly || submit.busy

        var save = function () {
          submit.run(
            function () {
              return postJson('/api-key', { value: value.trim() })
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
              'DSH 的 provider 用這把金鑰連本地代理。值就存在 DSH 的憑證庫（.credentials.yaml），可以被覆寫；留白不會清除，要換就貼新的。',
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
                : '一般情況下它就是 ~/.um-opencode/local-api-key 的內容；安裝腳本會自動同步。',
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
            h(Message, { text: submit.error, tone: 'umpod_err' }),
            h(Message, { text: saved, tone: 'umpod_ok' }),
          ),
        )
      }

      /* ---------------------------------------------------------------- 用量 */

      function UsageCard(props) {
        var state = useState(null)
        var data = state[0]
        var setData = state[1]
        var errorState = useState(null)
        var error = errorState[0]
        var setError = errorState[1]
        var aliveRef = useRef(true)

        useEffect(function () {
          aliveRef.current = true
          var load = function () {
            getJson('/usage')
              .then(function (next) {
                if (!aliveRef.current) return
                setData(next)
                setError(null)
              })
              .catch(function (err) {
                if (!aliveRef.current) return
                setError(errorText(err))
              })
          }
          load()
          var timer = setInterval(load, USAGE_POLL_MS)
          return function () {
            aliveRef.current = false
            clearInterval(timer)
          }
        }, [])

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
        var state = useState(null)
        var data = state[0]
        var setData = state[1]
        var errorState = useState(null)
        var error = errorState[0]
        var setError = errorState[1]
        var submit = useSubmit()
        var doneState = useState(null)
        var done = doneState[0]
        var setDone = doneState[1]
        var aliveRef = useRef(true)

        useEffect(
          function () {
            aliveRef.current = true
            var load = function () {
              getJson('/logs')
                .then(function (next) {
                  if (!aliveRef.current) return
                  setData(next)
                  setError(null)
                })
                .catch(function (err) {
                  if (!aliveRef.current) return
                  setError(errorText(err))
                })
            }
            load()
            var timer = setInterval(load, LOGS_POLL_MS)
            return function () {
              aliveRef.current = false
              clearInterval(timer)
            }
          },
          [],
        )

        var clean = function () {
          submit.run(function () {
            return postJson('/logs/rotate', {})
          }).then(function (result) {
            if (!result) return
            // 清理的回應就是一份新快照，但沒有 available 欄位；補上才不會
            // 讓卡片在清理成功後又顯示「看門狗還沒留下快照」。
            setData(Object.assign({ available: true }, result))
            setDone('已清理')
            setTimeout(function () {
              setDone(null)
            }, MESSAGE_MS)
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

        useEffect(
          function () {
            if (!done) return undefined
            var timer = setTimeout(function () {
              setDone(null)
            }, MESSAGE_MS)
            return function () {
              clearTimeout(timer)
            }
          },
          [done],
        )

        var configured = provider.configured === true
        var hasModels = Number(provider.models) > 0
        var noEntry = provider.entry === false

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
              var text = result && result.created ? '已建立 um-genai provider' : '已補上缺少的欄位'
              var count = result && result.provider ? Number(result.provider.models) || 0 : 0
              var models = (result && result.models) || {}
              if (models.ok) {
                text += '，寫入 ' + count + ' 個模型。重啟 DSH 後模型選單就會出現。'
              } else if (result && result.rolledBack) {
                text =
                  '沒有建立 provider：抓不到模型清單（' +
                  (models.error || '未知原因') +
                  '）。已經把剛寫進去的 provider 收回，DSH 不會因此載入失敗。先到「UM 帳號」登入、確認代理跑得起來，再按一次。'
              } else {
                text += '，但模型清單沒寫進去：' + (models.error || '未知原因')
              }
              setDone(text)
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
              'DSH 的模型選單來自 llm-pi-ai 的 providers.um-genai 設定，不是外掛註冊的。這裡按一下會把那一小段寫進 profile 的 cordis.patch.yml，再連本機代理抓 gateway 目前提供的模型 id。',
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
                  ? '已經有 provider 了；按下去只會補上缺少的欄位並重新抓模型清單，你手動調過的值不會被蓋掉。'
                  : '還沒建立。按下去會寫入 displayName、apiKeyEnv、api、baseURL 與模型清單。',
            ),
          ),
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

      /* ---------------------------------------------------------------- 分頁 */

      function Section(props) {
        var dataState = useState(null)
        var data = dataState[0]
        var setData = dataState[1]
        var errorState = useState(null)
        var error = errorState[0]
        var setError = errorState[1]
        var loadingState = useState(true)
        var loading = loadingState[0]
        var setLoading = loadingState[1]
        var nonceState = useState(0)
        var nonce = nonceState[0]
        var setNonce = nonceState[1]
        var aliveRef = useRef(true)

        useEffect(
          function () {
            aliveRef.current = true
            var load = function () {
              getJson('/status')
                .then(function (next) {
                  if (!aliveRef.current) return
                  setData(next)
                  setError(null)
                  setLoading(false)
                })
                .catch(function (err) {
                  if (!aliveRef.current) return
                  setError(errorText(err))
                  setLoading(false)
                })
            }
            load()
            var timer = setInterval(load, POLL_MS)
            return function () {
              aliveRef.current = false
              clearInterval(timer)
            }
          },
          [nonce],
        )

        var reload = useCallback(function () {
          setNonce(function (value) {
            return value + 1
          })
        }, [])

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
            h(ProviderCard, { data: data, onSaved: reload }),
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
