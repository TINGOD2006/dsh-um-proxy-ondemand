/**
 * 設定頁 bundle 的載入契約 smoke test（不開瀏覽器、不渲染 React 樹）。
 *
 * 這個 bundle 是手寫的 `window.__ModuleLoader__` 模組，沒有建置步驟；
 * 這裡只確保它仍能被 loader 解析、factory 只用 `require('react')` 取得
 * 四個 hook／createElement、apply 會掛上 `settings.section` 並回傳正確
 * 的 id/label/order。真正的 hook 行為由 host 的設定頁在瀏覽器執行。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const CLIENT = new URL('../lib/client.js', import.meta.url)

function loadClient() {
  let definition = null
  const sandbox = {
    window: { __ModuleLoader__: { load(def) { definition = def } } },
  }
  vm.runInNewContext(fs.readFileSync(CLIENT, 'utf8'), sandbox, { filename: 'lib/client.js' })
  assert.ok(definition, 'client.js 必須向 window.__ModuleLoader__.load 註冊模組')
  return definition
}

test('client bundle 向 loader 註冊的 id 與 factory 所需 symbol 一致', () => {
  const definition = loadClient()
  assert.equal(definition.id, 'dsh-um-proxy-ondemand')
  assert.equal(typeof definition.factory, 'function')

  const requested = []
  const react = {
    createElement: (...args) => ({ kind: 'element', args }),
    Fragment: Symbol('Fragment'),
    useState: () => { throw new Error('hooks are only called while rendering') },
    useEffect: () => { throw new Error('hooks are only called while rendering') },
    useCallback: () => { throw new Error('hooks are only called while rendering') },
    useRef: () => { throw new Error('hooks are only called while rendering') },
  }
  const exports = definition.factory((id) => {
    requested.push(id)
    if (id === 'react') return react
    throw new Error(`unexpected require: ${id}`)
  })
  assert.deepEqual(requested, ['react'])
  assert.equal(exports.name, 'dsh-um-proxy-ondemand')
  assert.deepEqual([...exports.inject], ['slots'])
})

test('apply 註冊 settings.section 並回傳可渲染的 Slot 元件', () => {
  const definition = loadClient()
  const react = {
    createElement: (...args) => ({ kind: 'element', args }),
    Fragment: Symbol('Fragment'),
    useState: () => { throw new Error('unexpected hook execution') },
    useEffect: () => { throw new Error('unexpected hook execution') },
    useCallback: () => { throw new Error('unexpected hook execution') },
    useRef: () => { throw new Error('unexpected hook execution') },
  }
  const exports = definition.factory(() => react)

  const registrations = []
  const effects = []
  const ctx = {
    effect(fn) { effects.push(fn) },
    slots: {
      inject(name, callback) {
        assert.equal(name, 'settings.section')
        return callback()
      },
      register(meta, render) {
        registrations.push({ meta, render })
        return () => {}
      },
    },
  }
  exports.apply(ctx)

  assert.equal(effects.length, 1)
  assert.equal(typeof effects[0](), 'function', 'injectCss effect 要回傳 disposer')
  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].meta.name, 'settings.section')
  assert.equal(registrations[0].meta.id, 'um-proxy-ondemand')
  assert.equal(registrations[0].meta.order, 48)
  assert.equal(registrations[0].meta.label(), 'UM 代理')
  const element = registrations[0].render({})
  assert.equal(element.kind, 'element')
})
