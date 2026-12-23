/**
 * lib/schedules.js 的單元 / reconcile 測試。
 *
 * 全部使用 fake PowerShell runner 與臨時目錄，不呼叫真實 Task Scheduler、
 * 不註冊任何排程。真實註冊需在正常互動使用者 session 另外驗證。
 *
 * 用法：node --test test/schedules_unit.mjs
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  MANAGED_MARKER,
  SCHEDULE_DESIGN,
  SCHEDULE_STATUS_FILE,
  SCHEDULE_TIMEOUT_MS,
  ScheduleBridgeError,
  createSchedulerRunner,
  ensureSchedules,
  inspectSchedules,
  readScheduleStatus,
  reconcileSchedules,
  removeSchedules,
  scheduleSpecs,
  scheduleStatusPath,
  schedulerScriptPath,
} from '../lib/schedules.js'

const FIXED_NOW = Date.UTC(2026, 11, 17, 3, 20, 0)

function makeTempDir(prefix = 'dsh-schedules-') {
  // TMP/TEMP 在某些受限的 Windows sandbox 可能不可寫；優雅退回 workspace 的
  // .tmp-test（已被 .gitignore 忽略）再試一次。
  const roots = [os.tmpdir(), path.join(process.cwd(), '.tmp-test')]
  let lastError = null
  for (const root of roots) {
    try {
      fs.mkdirSync(root, { recursive: true })
      return fs.mkdtempSync(path.join(root, prefix))
    } catch (error) {
      lastError = error
    }
  }
  throw lastError ?? new Error('cannot create a temporary directory')
}

function fixture(t) {
  const base = makeTempDir()
  t.after(() => {
    try {
      fs.rmSync(base, { recursive: true, force: true })
    } catch {
      /* Windows 上偶爾有短暫檔案鎖；不讓 cleanup 蓋掉測試結果 */
    }
  })
  const home = path.join(base, 'home')
  const rootDir = path.join(base, 'plugin root')
  const scripts = path.join(rootDir, 'scripts')
  fs.mkdirSync(scripts, { recursive: true })
  for (const file of ['um-renew.py', 'um-models-sync.py', 'um-scheduled-tasks.ps1']) {
    fs.writeFileSync(path.join(scripts, file), '# fixture\n', 'utf8')
  }
  const python = path.join(base, 'python bin', 'pythonw.exe')
  fs.mkdirSync(path.dirname(python), { recursive: true })
  fs.writeFileSync(python, 'fixture', 'utf8')
  const specs = scheduleSpecs({ rootDir, python })
  return { base, home, rootDir, scripts, python, specs }
}

function desiredRaw(spec, overrides = {}) {
  return {
    name: spec.name,
    taskPath: spec.taskPath,
    exists: true,
    description: MANAGED_MARKER,
    state: 'Ready',
    enabled: true,
    actions: [{ ...spec.action }],
    triggers: [{
      type: 'TimeTrigger',
      enabled: true,
      repetitionInterval: spec.trigger.repetitionInterval,
      startBoundary: '2026-12-17T03:21:00',
    }],
    settings: { ...spec.settings, executionTimeLimit: spec.executionTimeLimit },
    principal: { ...spec.principal, userId: 'TEST\\tester', isCurrentUser: true },
    lastRunAt: null,
    nextRunAt: null,
    lastResult: null,
    ...overrides,
  }
}

/**
 * 模擬 Task Scheduler + scripts/um-scheduled-tasks.ps1 的協議。
 * 它也在 register update / remove 時檢查 marker，刻意鏡像 PowerShell 的防護。
 */
function createFakeScheduler({ specs, gate = null } = {}) {
  const store = new Map()
  const calls = []
  const specByName = new Map(specs.map((spec) => [spec.name, spec]))

  function snapshotFromRegister(request) {
    return {
      name: request.task.name,
      taskPath: request.task.taskPath,
      exists: true,
      description: request.marker,
      state: 'Ready',
      enabled: true,
      actions: [{ ...request.task.action }],
      triggers: [{
        type: 'TimeTrigger',
        enabled: true,
        repetitionInterval: `PT${request.task.intervalMinutes}M`,
        startBoundary: request.task.startBoundary,
      }],
      settings: {
        multipleInstances: 'IgnoreNew',
        startWhenAvailable: true,
        disallowStartIfOnBatteries: false,
        stopIfGoingOnBatteries: false,
        runOnlyIfIdle: false,
        runOnlyIfNetworkAvailable: false,
        wakeToRun: false,
        hidden: false,
        enabled: true,
        executionTimeLimit: `PT${request.task.executionTimeLimitMinutes}M`,
      },
      principal: {
        userId: 'TEST\\tester',
        logonType: 'InteractiveToken',
        runLevel: 'LeastPrivilege',
        isCurrentUser: true,
      },
      lastRunAt: null,
      nextRunAt: null,
      lastResult: null,
    }
  }

  const runner = async (input) => {
    const request = structuredClone(input)
    calls.push(request)
    if (gate) await gate(request, calls.length)
    if (request.operation === 'inspect') {
      return {
        ok: true,
        tasks: request.tasks.map((requested) => {
          const stored = store.get(requested.name)
          if (!stored) return { name: requested.name, taskPath: requested.taskPath, exists: false }
          return structuredClone(stored)
        }),
      }
    }
    if (request.operation === 'register') {
      const existing = store.get(request.task.name)
      if (request.mode === 'create') {
        if (existing) return { ok: false, error: { code: 'already_exists', message: 'Task already exists' } }
        store.set(request.task.name, snapshotFromRegister(request))
        return { ok: true, name: request.task.name, taskPath: request.task.taskPath, mode: 'create' }
      }
      if (request.mode === 'update') {
        if (!existing) return { ok: false, error: { code: 'not_found', message: 'Task does not exist' } }
        if (!String(existing.description ?? '').startsWith(request.marker)) {
          return { ok: false, error: { code: 'not_owned', message: 'Refusing to update an unowned task' } }
        }
        store.set(request.task.name, snapshotFromRegister(request))
        return { ok: true, name: request.task.name, taskPath: request.task.taskPath, mode: 'update' }
      }
      return { ok: false, error: { code: 'invalid_request', message: 'bad mode' } }
    }
    if (request.operation === 'remove') {
      const existing = store.get(request.task.name)
      if (!existing) return { ok: true, removed: false, name: request.task.name, taskPath: request.task.taskPath }
      if (!String(existing.description ?? '').startsWith(request.marker)) {
        return { ok: false, error: { code: 'not_owned', message: 'Refusing to remove an unowned task' } }
      }
      store.delete(request.task.name)
      return { ok: true, removed: true, name: request.task.name, taskPath: request.task.taskPath }
    }
    throw new Error(`unexpected fake operation: ${request.operation}`)
  }

  return {
    runner,
    calls,
    store,
    specByName,
    rawForSpec(spec, overrides = {}) {
      return desiredRaw(spec, overrides)
    },
  }
}

function optionsFor(f, fake, extra = {}) {
  return {
    home: f.home,
    rootDir: f.rootDir,
    python: f.python,
    runner: fake.runner,
    now: FIXED_NOW,
    ...extra,
  }
}

function assertTaskShape(task) {
  for (const key of [
    'id', 'name', 'taskPath', 'intervalMinutes', 'status', 'owned', 'installed', 'enabled',
    'actionMatches', 'lastRunAt', 'nextRunAt', 'lastResult', 'error',
  ]) {
    assert.ok(Object.prototype.hasOwnProperty.call(task, key), `task missing ${key}`)
  }
}

function assertStatusShape(status) {
  assert.ok(status && typeof status === 'object')
  for (const key of ['platform', 'ok', 'state', 'checkedAt', 'tasks']) {
    assert.ok(Object.prototype.hasOwnProperty.call(status, key), `status missing ${key}`)
  }
  assert.ok(Array.isArray(status.tasks))
  for (const task of status.tasks) assertTaskShape(task)
}

test('SCHEDULE_DESIGN / scheduleSpecs：固定設計與含空格、引號的路徑', () => {
  assert.equal(SCHEDULE_DESIGN.marker, MANAGED_MARKER)
  assert.equal(MANAGED_MARKER, 'dsh-um-proxy-ondemand:managed:v1')
  assert.ok(Object.isFrozen(SCHEDULE_DESIGN))
  assert.equal(SCHEDULE_TIMEOUT_MS >= 20_000 && SCHEDULE_TIMEOUT_MS <= 30_000, true)

  const rootDir = "C:\\A & B's tools\\DeepSeek Harness\\plugin root"
  const python = 'C:\\Program Files\\Python 3.14\\pythonw.exe'
  const specs = scheduleSpecs({ rootDir, python })
  assert.equal(specs.length, 2)
  const [renew, models] = specs
  assert.equal(renew.id, 'renew')
  assert.equal(renew.name, 'UMGenAIProxy-Renew')
  assert.equal(renew.taskPath, '\\')
  assert.equal(renew.intervalMinutes, 5)
  assert.equal(renew.interval, 'PT5M')
  assert.equal(renew.executionTimeLimit, 'PT15M')
  assert.equal(renew.action.execute, python)
  assert.equal(renew.action.arguments, '-B "C:\\A & B\'s tools\\DeepSeek Harness\\plugin root\\scripts\\um-renew.py"')
  assert.equal(renew.action.workingDirectory, path.join(rootDir, 'scripts'))
  assert.equal(renew.scriptPath, path.join(rootDir, 'scripts', 'um-renew.py'))
  assert.equal(renew.description, MANAGED_MARKER)
  assert.deepEqual(renew.principal, { logonType: 'InteractiveToken', runLevel: 'LeastPrivilege' })
  assert.deepEqual(renew.settings, {
    multipleInstances: 'IgnoreNew',
    startWhenAvailable: true,
    disallowStartIfOnBatteries: false,
    stopIfGoingOnBatteries: false,
    runOnlyIfIdle: false,
    runOnlyIfNetworkAvailable: false,
    wakeToRun: false,
    hidden: false,
    enabled: true,
  })
  assert.equal(models.id, 'models')
  assert.equal(models.name, 'UMGenAIProxy-Models')
  assert.equal(models.intervalMinutes, 30)
  assert.equal(models.interval, 'PT30M')
  assert.equal(models.executionTimeLimit, 'PT5M')
  assert.equal(
    models.action.arguments,
    '-B "C:\\A & B\'s tools\\DeepSeek Harness\\plugin root\\scripts\\um-models-sync.py" --auto',
  )
  assert.equal(models.trigger.startBoundaryOffsetMinutes, 2)
  assert.equal(renew.trigger.startBoundaryOffsetMinutes, 1)
  assert.equal(schedulerScriptPath('C:\\plugin root'), 'C:\\plugin root\\scripts\\um-scheduled-tasks.ps1')
})

test('ensure：建立兩個 task；第二次 ensure 為 no-op，inspect 只讀', async (t) => {
  const f = fixture(t)
  const fake = createFakeScheduler({ specs: f.specs })
  assert.equal(readScheduleStatus(f.home), null)
  assert.equal(fs.existsSync(scheduleStatusPath(f.home)), false)

  const first = await ensureSchedules(optionsFor(f, fake))
  assertStatusShape(first)
  assert.equal(first.platform, 'win32')
  assert.equal(first.action, 'ensure')
  assert.equal(first.checkedAt, FIXED_NOW)
  assert.equal(first.ok, true)
  assert.equal(first.state, 'ok')
  assert.equal(first.error, null)
  assert.deepEqual(first.tasks.map((task) => task.status), ['created', 'created'])
  for (const task of first.tasks) {
    assert.equal(task.owned, true)
    assert.equal(task.installed, true)
    assert.equal(task.enabled, true)
    assert.equal(task.actionMatches, true)
    assert.equal(task.error, null)
  }
  assert.equal(fake.store.size, 2)
  assert.deepEqual(fake.calls.map((call) => call.operation), ['inspect', 'register', 'register'])
  const registers = fake.calls.filter((call) => call.operation === 'register')
  assert.deepEqual(registers.map((call) => call.mode), ['create', 'create'])
  for (const call of registers) {
    assert.equal(call.marker, MANAGED_MARKER)
    assert.ok(['UMGenAIProxy-Renew', 'UMGenAIProxy-Models'].includes(call.task.name))
    assert.match(call.task.startBoundary, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/)
    assert.equal(Object.prototype.hasOwnProperty.call(call, 'password'), false)
    assert.equal(JSON.stringify(call).toLowerCase().includes('password'), false)
  }
  const renewRegister = registers.find((call) => call.task.name === 'UMGenAIProxy-Renew')
  const modelsRegister = registers.find((call) => call.task.name === 'UMGenAIProxy-Models')
  assert.equal(renewRegister.task.intervalMinutes, 5)
  assert.equal(renewRegister.task.executionTimeLimitMinutes, 15)
  assert.equal(modelsRegister.task.intervalMinutes, 30)
  assert.equal(modelsRegister.task.executionTimeLimitMinutes, 5)
  assert.equal(modelsRegister.task.action.arguments, `-B "${path.join(f.rootDir, 'scripts', 'um-models-sync.py')}" --auto`)

  const state = readScheduleStatus(f.home)
  assert.deepEqual(state, first)
  assert.deepEqual(JSON.parse(fs.readFileSync(scheduleStatusPath(f.home), 'utf8')), first)
  assert.equal(fs.readdirSync(f.home).some((name) => name.includes('.tmp')), false)

  fake.calls.length = 0
  const second = await ensureSchedules(optionsFor(f, fake))
  assert.equal(second.ok, true)
  assert.equal(second.state, 'ok')
  assert.deepEqual(second.tasks.map((task) => task.status), ['noop', 'noop'])
  assert.deepEqual(fake.calls.map((call) => call.operation), ['inspect'])
  assert.equal(fake.store.size, 2)

  fake.calls.length = 0
  const inspected = await inspectSchedules(optionsFor(f, fake))
  assert.equal(inspected.ok, true)
  assert.equal(inspected.action, 'inspect')
  assert.equal(inspected.state, 'ok')
  assert.deepEqual(inspected.tasks.map((task) => task.status), ['present', 'present'])
  assert.deepEqual(fake.calls.map((call) => call.operation), ['inspect'])
})

test('owned task 漂移：inspect 回 update_required，ensure 只更新該 task 一次，之後回到 no-op', async (t) => {
  const f = fixture(t)
  const fake = createFakeScheduler({ specs: f.specs })
  await ensureSchedules(optionsFor(f, fake))
  const renew = fake.store.get('UMGenAIProxy-Renew')
  renew.settings.startWhenAvailable = false
  assert.equal(fake.store.get('UMGenAIProxy-Models').settings.startWhenAvailable, true)

  fake.calls.length = 0
  const inspected = await inspectSchedules(optionsFor(f, fake))
  assert.deepEqual(inspected.tasks.map((task) => task.status), ['update_required', 'present'])
  assert.equal(inspected.ok, false)
  assert.equal(inspected.state, 'attention')
  assert.deepEqual(fake.calls.map((call) => call.operation), ['inspect'])

  fake.calls.length = 0
  const updated = await ensureSchedules(optionsFor(f, fake))
  assert.deepEqual(updated.tasks.map((task) => task.status), ['updated', 'noop'])
  assert.equal(updated.ok, true)
  assert.equal(updated.state, 'ok')
  assert.equal(updated.tasks[0].actionMatches, true)
  assert.equal(updated.tasks[0].owned, true)
  assert.deepEqual(fake.calls.map((call) => call.operation), ['inspect', 'register'])
  assert.equal(fake.calls[1].mode, 'update')
  assert.equal(fake.calls[1].task.name, 'UMGenAIProxy-Renew')
  assert.equal(fake.store.get('UMGenAIProxy-Renew').settings.startWhenAvailable, true)

  fake.calls.length = 0
  const stable = await ensureSchedules(optionsFor(f, fake))
  assert.deepEqual(stable.tasks.map((task) => task.status), ['noop', 'noop'])
  assert.deepEqual(fake.calls.map((call) => call.operation), ['inspect'])
})

test('同名但沒有 ownership marker 的排程：衝突且完全不修改、不刪除', async (t) => {
  const f = fixture(t)
  const fake = createFakeScheduler({ specs: f.specs })
  const renewSpec = f.specs.find((spec) => spec.id === 'renew')
  const userTask = desiredRaw(renewSpec, { description: 'my own renew task' })
  fake.store.set('UMGenAIProxy-Renew', userTask)
  const before = structuredClone(fake.store.get('UMGenAIProxy-Renew'))

  const result = await ensureSchedules(optionsFor(f, fake))
  assert.deepEqual(result.tasks.map((task) => task.status), ['conflict_external', 'created'])
  assert.equal(result.tasks[0].owned, false)
  assert.equal(result.tasks[0].installed, true)
  assert.equal(result.tasks[0].error.code, 'conflict_external')
  assert.equal(result.ok, false)
  assert.equal(result.state, 'attention')
  assert.equal(fake.calls.some((call) => call.operation === 'register' && call.task.name === 'UMGenAIProxy-Renew'), false)
  assert.deepEqual(fake.store.get('UMGenAIProxy-Renew'), before)

  fake.calls.length = 0
  const again = await ensureSchedules(optionsFor(f, fake))
  assert.deepEqual(again.tasks.map((task) => task.status), ['conflict_external', 'noop'])
  assert.deepEqual(fake.calls.map((call) => call.operation), ['inspect'])
  assert.deepEqual(fake.store.get('UMGenAIProxy-Renew'), before)

  fake.calls.length = 0
  const removed = await removeSchedules(optionsFor(f, fake))
  assert.deepEqual(removed.tasks.map((task) => task.status), ['conflict_external', 'removed'])
  assert.equal(fake.calls.some((call) => call.operation === 'remove' && call.task.name === 'UMGenAIProxy-Renew'), false)
  assert.equal(fake.calls.some((call) => call.operation === 'remove' && call.task.name === 'UMGenAIProxy-Models'), true)
  assert.deepEqual(fake.store.get('UMGenAIProxy-Renew'), before)
  assert.equal(fake.store.has('UMGenAIProxy-Models'), false)
})

test('owned Disabled task：disabled_by_user，ensure/inspect 不重新啟用；明確 remove 可移除', async (t) => {
  const f = fixture(t)
  const fake = createFakeScheduler({ specs: f.specs })
  await ensureSchedules(optionsFor(f, fake))
  const renew = fake.store.get('UMGenAIProxy-Renew')
  renew.state = 'Disabled'
  renew.enabled = false
  renew.settings.enabled = false
  const before = structuredClone(renew)

  fake.calls.length = 0
  const ensured = await ensureSchedules(optionsFor(f, fake))
  assert.deepEqual(ensured.tasks.map((task) => task.status), ['disabled_by_user', 'noop'])
  assert.equal(ensured.tasks[0].owned, true)
  assert.equal(ensured.tasks[0].enabled, false)
  assert.equal(ensured.tasks[0].error, null)
  assert.equal(ensured.ok, false)
  assert.equal(ensured.state, 'attention')
  assert.deepEqual(fake.calls.map((call) => call.operation), ['inspect'])
  assert.deepEqual(fake.store.get('UMGenAIProxy-Renew'), before)

  fake.calls.length = 0
  const inspected = await inspectSchedules(optionsFor(f, fake))
  assert.equal(inspected.tasks[0].status, 'disabled_by_user')
  assert.deepEqual(fake.calls.map((call) => call.operation), ['inspect'])
  assert.deepEqual(fake.store.get('UMGenAIProxy-Renew'), before)

  // 明確按「移除」時，owned 且被停用的 task 仍可移除；自動化路徑則不會。
  const removed = await removeSchedules(optionsFor(f, fake))
  assert.deepEqual(removed.tasks.map((task) => task.status), ['removed', 'removed'])
  assert.equal(fake.store.size, 0)
})

test('owned task 指向另一個仍存在的插件安裝：owned_by_other_install，不更新也不刪除', async (t) => {
  const f = fixture(t)
  const fake = createFakeScheduler({ specs: f.specs })
  await ensureSchedules(optionsFor(f, fake))
  const otherScript = path.join(f.base, 'other plugin', 'scripts', 'um-renew.py')
  fs.mkdirSync(path.dirname(otherScript), { recursive: true })
  fs.writeFileSync(otherScript, '# another installation\n', 'utf8')
  const renew = fake.store.get('UMGenAIProxy-Renew')
  renew.actions[0].arguments = `-B "${otherScript}"`
  const before = structuredClone(renew)

  fake.calls.length = 0
  const ensured = await ensureSchedules(optionsFor(f, fake))
  assert.deepEqual(ensured.tasks.map((task) => task.status), ['owned_by_other_install', 'noop'])
  assert.equal(ensured.tasks[0].owned, true)
  assert.equal(ensured.tasks[0].error.code, 'owned_by_other_install')
  assert.equal(ensured.ok, false)
  assert.equal(ensured.state, 'attention')
  assert.deepEqual(fake.calls.map((call) => call.operation), ['inspect'])
  assert.deepEqual(fake.store.get('UMGenAIProxy-Renew'), before)

  fake.calls.length = 0
  const removed = await removeSchedules(optionsFor(f, fake))
  assert.deepEqual(removed.tasks.map((task) => task.status), ['owned_by_other_install', 'removed'])
  assert.equal(fake.calls.some((call) => call.operation === 'remove' && call.task.name === 'UMGenAIProxy-Renew'), false)
  assert.deepEqual(fake.store.get('UMGenAIProxy-Renew'), before)
})

test('remove：只刪 owned；absent 是 idempotent；狀態檔同步更新', async (t) => {
  const f = fixture(t)
  const fake = createFakeScheduler({ specs: f.specs })
  const renewSpec = f.specs[0]
  const modelsSpec = f.specs[1]
  fake.store.set('UMGenAIProxy-Renew', desiredRaw(renewSpec))
  fake.store.set('UMGenAIProxy-Models', desiredRaw(modelsSpec, { description: 'external model task' }))

  const result = await removeSchedules(optionsFor(f, fake))
  assertStatusShape(result)
  assert.deepEqual(result.tasks.map((task) => task.status), ['removed', 'conflict_external'])
  assert.equal(result.tasks[0].installed, false)
  assert.equal(result.tasks[0].owned, false)
  assert.equal(result.tasks[0].enabled, false)
  assert.equal(result.tasks[0].actionMatches, false)
  assert.equal(result.tasks[0].lastRunAt, null)
  assert.equal(result.tasks[1].installed, true)
  assert.equal(result.tasks[1].owned, false)
  assert.equal(result.tasks[1].error.code, 'conflict_external')
  assert.equal(result.ok, false)
  assert.equal(result.state, 'attention')
  assert.deepEqual(fake.calls.map((call) => call.operation), ['inspect', 'remove'])
  assert.equal(fake.calls[1].task.name, 'UMGenAIProxy-Renew')
  assert.equal(fake.store.has('UMGenAIProxy-Renew'), false)
  assert.equal(fake.store.has('UMGenAIProxy-Models'), true)
  assert.deepEqual(readScheduleStatus(f.home), result)

  fake.calls.length = 0
  const again = await removeSchedules(optionsFor(f, fake))
  assert.deepEqual(again.tasks.map((task) => task.status), ['absent', 'conflict_external'])
  assert.deepEqual(fake.calls.map((call) => call.operation), ['inspect'])
  assert.deepEqual(readScheduleStatus(f.home), again)
})

test('remove：兩個 task 都不存在時是 ok 的 no-op（absent/absent），仍寫狀態', async (t) => {
  const f = fixture(t)
  const fake = createFakeScheduler({ specs: f.specs })
  const result = await removeSchedules(optionsFor(f, fake))
  assert.deepEqual(result.tasks.map((task) => task.status), ['absent', 'absent'])
  assert.equal(result.ok, true)
  assert.equal(result.state, 'ok')
  assert.deepEqual(fake.calls.map((call) => call.operation), ['inspect'])
  assert.deepEqual(readScheduleStatus(f.home), result)
})

test('single-flight：同 home+action 的並發 ensure 只跑一次，兩個呼叫者各自的 onChange 都會收到', async (t) => {
  const f = fixture(t)
  let release
  const wait = new Promise((resolve) => { release = resolve })
  let gateUsed = false
  const fake = createFakeScheduler({
    specs: f.specs,
    async gate(request) {
      if (request.operation === 'inspect' && !gateUsed) {
        gateUsed = true
        await wait
      }
    },
  })
  const firstChanges = []
  const secondChanges = []
  const p1 = ensureSchedules(optionsFor(f, fake, { onChange: (status) => firstChanges.push(status) }))
  const p2 = ensureSchedules(optionsFor(f, fake, { onChange: (status) => secondChanges.push(status) }))
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(fake.calls.map((call) => call.operation), ['inspect'])
  release()
  const [first, second] = await Promise.all([p1, p2])
  assert.strictEqual(first, second)
  assert.equal(first.ok, true)
  assert.equal(firstChanges.length, 1)
  assert.equal(secondChanges.length, 1)
  assert.strictEqual(firstChanges[0], first)
  assert.strictEqual(secondChanges[0], first)
  assert.deepEqual(fake.calls.map((call) => call.operation), ['inspect', 'register', 'register'])

  fake.calls.length = 0
  const next = await ensureSchedules(optionsFor(f, fake))
  assert.deepEqual(next.tasks.map((task) => task.status), ['noop', 'noop'])
  assert.deepEqual(fake.calls.map((call) => call.operation), ['inspect'])
})

test('validation：相對 python、不存在的 python 都回 failed 且不呼叫 runner', async (t) => {
  const f = fixture(t)
  const fake = createFakeScheduler({ specs: f.specs })

  const relative = await ensureSchedules(optionsFor(f, fake, { python: 'pythonw.exe' }))
  assert.deepEqual(relative.tasks.map((task) => task.status), ['failed', 'failed'])
  assert.deepEqual(relative.tasks.map((task) => task.error.code), ['python_not_absolute', 'python_not_absolute'])
  assert.equal(relative.tasks[0].error.stage, 'validate')
  assert.equal(relative.ok, false)
  assert.equal(relative.state, 'failed')
  assert.equal(fake.calls.length, 0)
  assert.deepEqual(readScheduleStatus(f.home), relative)

  const missing = path.join(f.base, 'no such python', 'pythonw.exe')
  const absent = await ensureSchedules(optionsFor(f, fake, { python: missing }))
  assert.deepEqual(absent.tasks.map((task) => task.error.code), ['python_not_found', 'python_not_found'])
  assert.equal(absent.ok, false)
  assert.equal(fake.calls.length, 0)

  fs.rmSync(path.join(f.scripts, 'um-renew.py'))
  const partial = await ensureSchedules(optionsFor(f, fake, { python: f.python }))
  assert.deepEqual(partial.tasks.map((task) => task.status), ['failed', 'created'])
  assert.equal(partial.tasks[0].error.code, 'script_missing')
  assert.equal(partial.tasks[1].status, 'created')
  assert.deepEqual(fake.calls.map((call) => call.operation), ['inspect', 'register'])
  assert.equal(fake.calls[1].task.name, 'UMGenAIProxy-Models')
})

test('非 Windows：unsupported_platform，不呼叫 runner，仍回傳並寫入結構化狀態', async (t) => {
  const f = fixture(t)
  const fake = createFakeScheduler({ specs: f.specs })
  const result = await ensureSchedules(optionsFor(f, fake, { platform: 'linux' }))
  assert.equal(result.platform, 'linux')
  assert.equal(result.ok, false)
  assert.equal(result.state, 'unsupported_platform')
  assert.equal(result.error.stage, 'platform')
  assert.equal(result.error.code, 'unsupported_platform')
  assert.deepEqual(result.tasks.map((task) => task.status), ['unsupported_platform', 'unsupported_platform'])
  assert.equal(fake.calls.length, 0)
  assert.deepEqual(readScheduleStatus(f.home), result)
})

test('runner 錯誤：timeout / access_denied / 無效回應都變成 failed status，不 reject', async (t) => {
  const f = fixture(t)

  const timeoutRunner = async () => {
    const error = new Error('spawn bridge timed out')
    error.code = 'timeout'
    throw error
  }
  const timedOut = await ensureSchedules({ home: f.home, rootDir: f.rootDir, python: f.python, runner: timeoutRunner, now: FIXED_NOW })
  assert.equal(timedOut.ok, false)
  assert.equal(timedOut.state, 'failed')
  assert.equal(timedOut.error.code, 'timeout')
  assert.deepEqual(timedOut.tasks.map((task) => task.status), ['failed', 'failed'])
  assert.equal(timedOut.tasks[0].error.stage, 'query')
  assert.equal(timedOut.tasks[0].error.code, 'timeout')
  assert.deepEqual(readScheduleStatus(f.home), timedOut)

  const deniedRunner = async () => ({ ok: false, error: { code: 'access_denied', message: 'Access is denied', hresult: -2147024891 } })
  const denied = await ensureSchedules({ home: f.home, rootDir: f.rootDir, python: f.python, runner: deniedRunner, now: FIXED_NOW })
  assert.equal(denied.state, 'failed')
  assert.equal(denied.error.code, 'access_denied')
  assert.equal(denied.tasks[0].error.code, 'access_denied')
  assert.equal(denied.tasks[0].error.hresult, -2147024891)

  const malformedRunner = async () => ({ ok: true, tasks: 'not-an-array' })
  const malformed = await ensureSchedules({ home: f.home, rootDir: f.rootDir, python: f.python, runner: malformedRunner, now: FIXED_NOW })
  assert.equal(malformed.state, 'failed')
  assert.equal(malformed.error.code, 'invalid_response')
  assert.equal(malformed.ok, false)
  assert.equal(fs.existsSync(scheduleStatusPath(f.home)), true)
})

test('create race：register 回 already_exists 時重查，符合 desired 就當 present，不覆寫 unowned', async (t) => {
  const f = fixture(t)
  const fake = createFakeScheduler({ specs: f.specs })
  const wrapped = async (request) => {
    if (request.operation === 'register' && request.mode === 'create' && request.task.name === 'UMGenAIProxy-Renew') {
      // 模擬另一個 DSH process 在我們 inspect 之後搶先建立。
      const otherFake = createFakeScheduler({ specs: f.specs })
      await otherFake.runner(request)
      fake.store.set(request.task.name, otherFake.store.get(request.task.name))
      return { ok: false, error: { code: 'already_exists', message: 'already exists' } }
    }
    return fake.runner(request)
  }
  const result = await ensureSchedules(optionsFor(f, { runner: wrapped }))
  assert.deepEqual(result.tasks.map((task) => task.status), ['present', 'created'])
  assert.equal(result.ok, true)
  assert.equal(result.state, 'ok')

  // 如果搶先存在的是別人的同名 task（沒有 marker），重查後回 conflict，不註冊也不更新。
  const f2 = fixture(t)
  const fake2 = createFakeScheduler({ specs: f2.specs })
  const renewSpec = f2.specs[0]
  const foreign = desiredRaw(renewSpec, { description: 'somebody else' })
  const wrapped2 = async (request) => {
    if (request.operation === 'register' && request.mode === 'create' && request.task.name === 'UMGenAIProxy-Renew') {
      fake2.store.set(request.task.name, structuredClone(foreign))
      return { ok: false, error: { code: 'already_exists', message: 'already exists' } }
    }
    return fake2.runner(request)
  }
  const conflict = await ensureSchedules(optionsFor(f2, { runner: wrapped2 }))
  assert.equal(conflict.tasks[0].status, 'conflict_external')
  assert.equal(conflict.tasks[0].owned, false)
  assert.equal(conflict.tasks[1].status, 'created')
  assert.deepEqual(fake2.store.get('UMGenAIProxy-Renew'), foreign)
})

test('狀態檔：原子替換、不留暫存檔；寫入失敗變成 persist 錯誤而不是 reject', async (t) => {
  const f = fixture(t)
  const fake = createFakeScheduler({ specs: f.specs })
  const first = await ensureSchedules(optionsFor(f, fake))
  assert.ok(fs.existsSync(scheduleStatusPath(f.home)))
  assert.deepEqual(fs.readdirSync(f.home), [SCHEDULE_STATUS_FILE])
  assert.deepEqual(JSON.parse(fs.readFileSync(scheduleStatusPath(f.home), 'utf8')), first)
  const second = await ensureSchedules(optionsFor(f, fake, { now: FIXED_NOW + 5000 }))
  assert.deepEqual(fs.readdirSync(f.home), [SCHEDULE_STATUS_FILE])
  assert.equal(readScheduleStatus(f.home).checkedAt, FIXED_NOW + 5000)
  assert.equal(second.checkedAt, FIXED_NOW + 5000)

  fs.writeFileSync(scheduleStatusPath(f.home), '{not json', 'utf8')
  assert.equal(readScheduleStatus(f.home), null)

  const fileHome = path.join(f.base, 'home-is-a-file')
  fs.writeFileSync(fileHome, 'not a directory', 'utf8')
  const changes = []
  const persistedFailure = await ensureSchedules({
    home: fileHome,
    rootDir: f.rootDir,
    python: f.python,
    runner: createFakeScheduler({ specs: f.specs }).runner,
    now: FIXED_NOW,
    onChange: (status) => changes.push(status),
  })
  assert.equal(persistedFailure.ok, false)
  assert.equal(persistedFailure.state, 'failed')
  assert.equal(persistedFailure.error.stage, 'persist')
  assert.equal(persistedFailure.error.code, 'persist_failed')
  assert.equal(changes.length, 1)
  assert.equal(changes[0].state, 'failed')
})

/**
 * 假 child process：只需要 EventEmitter + stdout/stderr + 可記錄的 stdin。
 * 不建立真正的 powershell.exe。
 */
function makeFakeChild() {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdinPayloads = []
  child.stdin = {
    on() {},
    end(payload, encoding) {
      child.stdinPayloads.push({ payload, encoding })
    },
  }
  child.killCalls = 0
  child.kill = () => {
    child.killCalls += 1
    return true
  }
  return child
}

test('createSchedulerRunner：spawn 參數安全、JSON 經 stdin、成功解析 stdout', async () => {
  const child = makeFakeChild()
  const spawnCalls = []
  const bridge = 'C:\\Program Files\\DeepSeek Harness\\plugin root\\scripts\\um-scheduled-tasks.ps1'
  const runner = createSchedulerRunner({
    scriptPath: bridge,
    timeoutMs: 1000,
    spawnImpl(command, args, options) {
      spawnCalls.push({ command, args, options })
      return child
    },
  })
  const pending = runner({ operation: 'inspect', tasks: [{ name: 'Naïve 任務', taskPath: '\\' }] })
  child.stdout.emit('data', Buffer.from('\uFEFF{"ok":true,"tasks":[]}', 'utf8'))
  child.emit('close', 0, null)
  const result = await pending
  assert.deepEqual(result, { ok: true, tasks: [] })
  assert.equal(spawnCalls.length, 1)
  assert.equal(spawnCalls[0].command, 'powershell.exe')
  assert.deepEqual(spawnCalls[0].args.slice(0, 6), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', bridge])
  assert.equal(spawnCalls[0].args.includes('-Command'), false)
  assert.equal(spawnCalls[0].options.windowsHide, true)
  assert.notEqual(spawnCalls[0].options.shell, true)
  assert.equal(child.stdinPayloads.length, 1)
  assert.equal(child.stdinPayloads[0].encoding, 'utf8')
  assert.deepEqual(JSON.parse(child.stdinPayloads[0].payload), {
    operation: 'inspect',
    tasks: [{ name: 'Naïve 任務', taskPath: '\\' }],
  })
})

test('createSchedulerRunner：timeout 會 kill child 並以 timeout 拒絕', async () => {
  const child = makeFakeChild()
  const runner = createSchedulerRunner({
    scriptPath: 'C:\\no spaces\\bridge.ps1',
    timeoutMs: 20,
    spawnImpl: () => child,
  })
  await assert.rejects(
    runner({ operation: 'inspect', tasks: [] }),
    (error) => error instanceof ScheduleBridgeError && error.code === 'timeout',
  )
  assert.equal(child.killCalls, 1)
})

test('createSchedulerRunner：spawn error、stderr-only exit、invalid JSON、輸出超限都結構化拒絕', async () => {
  const throwing = createSchedulerRunner({
    scriptPath: 'C:\\bridge.ps1',
    spawnImpl: () => { throw new Error('cannot find powershell') },
  })
  await assert.rejects(
    throwing({ operation: 'inspect', tasks: [] }),
    (error) => error instanceof ScheduleBridgeError && error.code === 'spawn_failed',
  )

  const badJsonChild = makeFakeChild()
  const badJson = createSchedulerRunner({ scriptPath: 'C:\\bridge.ps1', timeoutMs: 1000, spawnImpl: () => badJsonChild })
  const pendingBadJson = badJson({ operation: 'inspect', tasks: [] })
  badJsonChild.stdout.emit('data', Buffer.from('not json'))
  badJsonChild.stderr.emit('data', Buffer.from('a diagnostic'))
  badJsonChild.emit('close', 0, null)
  await assert.rejects(pendingBadJson, (error) => error instanceof ScheduleBridgeError && error.code === 'invalid_json')

  const noOutputChild = makeFakeChild()
  const noOutput = createSchedulerRunner({ scriptPath: 'C:\\bridge.ps1', timeoutMs: 1000, spawnImpl: () => noOutputChild })
  const pendingNoOutput = noOutput({ operation: 'inspect', tasks: [] })
  noOutputChild.stderr.emit('data', Buffer.from('Access is denied'))
  noOutputChild.emit('close', 1, null)
  await assert.rejects(pendingNoOutput, (error) => error instanceof ScheduleBridgeError && error.code === 'exit_error' && /Access is denied/.test(error.message))

  const overflowChild = makeFakeChild()
  const overflow = createSchedulerRunner({
    scriptPath: 'C:\\bridge.ps1',
    timeoutMs: 1000,
    maxOutputBytes: 16,
    spawnImpl: () => overflowChild,
  })
  const pendingOverflow = overflow({ operation: 'inspect', tasks: [] })
  overflowChild.stdout.emit('data', Buffer.from('0123456789abcdef-this-is-too-long'))
  await assert.rejects(pendingOverflow, (error) => error instanceof ScheduleBridgeError && error.code === 'output_limit')
  assert.equal(overflowChild.killCalls, 1)

  const errorEventChild = makeFakeChild()
  const errorEvent = createSchedulerRunner({ scriptPath: 'C:\\bridge.ps1', timeoutMs: 1000, spawnImpl: () => errorEventChild })
  const pendingError = errorEvent({ operation: 'inspect', tasks: [] })
  errorEventChild.emit('error', new Error('spawn EACCES'))
  await assert.rejects(pendingError, (error) => error instanceof ScheduleBridgeError && error.code === 'spawn_failed')
  assert.equal(errorEventChild.killCalls, 1)
})

test('reconcileSchedules 匯出 API 與 logger/onChange：失敗回傳結構化、logger 收到警告', async (t) => {
  const f = fixture(t)
  const fake = createFakeScheduler({ specs: f.specs })
  const loggerCalls = []
  const logged = await reconcileSchedules({
    ...optionsFor(f, fake, { action: 'inspect' }),
    logger: { info: (message) => loggerCalls.push(['info', message]), warn: (message) => loggerCalls.push(['warn', message]) },
  })
  assert.equal(logged.action, 'inspect')
  assert.equal(logged.ok, false) // 還沒有 task，inspect 回 missing
  assert.deepEqual(logged.tasks.map((task) => task.status), ['missing', 'missing'])
  assert.equal(loggerCalls.length, 1)
  assert.equal(loggerCalls[0][0], 'warn')

  const failedLogs = []
  const failed = await ensureSchedules({
    ...optionsFor(f, fake),
    runner: async () => { throw Object.assign(new Error('bridge down'), { code: 'spawn_failed' }) },
    logger: { info: (message) => failedLogs.push(['info', message]), warn: (message) => failedLogs.push(['warn', message]) },
  })
  assert.equal(failed.state, 'failed')
  assert.equal(failed.tasks[0].error.code, 'spawn_failed')
  assert.equal(failedLogs[0][0], 'warn')

  // 成功的 ensure 有 created 變更，logger.info 收到一筆；onChange 只有一筆。
  const changes = []
  const freshFake = createFakeScheduler({ specs: f.specs })
  const infoLogs = []
  const changed = await ensureSchedules({
    ...optionsFor(f, freshFake),
    onChange: (status) => changes.push(status),
    logger: { info: (message) => infoLogs.push(message), warn: () => {} },
  })
  assert.equal(changed.ok, true)
  assert.equal(changes.length, 1)
  assert.equal(infoLogs.length, 1)
  assert.match(infoLogs[0], /created|updated|schedules/)
})
