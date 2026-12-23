/**
 * Windows 背景排程（Task Scheduler）管理 —— 續期看門狗與模型同步。
 *
 * 這個模組只做四件事：
 *   1. 以固定、可預期的設計產生兩個 task spec；
 *   2. 透過 scripts/um-scheduled-tasks.ps1 的 JSON stdin/stdout 介面查詢 / 註冊 / 移除；
 *   3. 只維護自己建立的 task（RegistrationInfo.Description 的 marker），
 *      同名但沒有 marker 的使用者排程只回報衝突，不覆寫；
 *   4. 把結果原子寫到 `<home>/schedules-status.json`，失敗也回傳結構化 status。
 *
 * 刻意不在 import、readScheduleStatus()、GET status 時 spawn 或查 Task Scheduler。
 * 真正會叫 PowerShell 的只有 reconcileSchedules()（以及它的包裝函式）。
 *
 * @module dsh-um-proxy-ondemand/schedules
 */

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { detectPython, homeDir } from './paths.js'

/** Task Scheduler 查詢 / 註冊 / 移除的 PowerShell bridge。 */
export const SCHEDULE_BRIDGE_FILE = 'um-scheduled-tasks.ps1'

/** 插件擁有 task 的 marker；放在 RegistrationInfo.Description。 */
export const MANAGED_MARKER = 'dsh-um-proxy-ondemand:managed:v1'

/** 狀態檔名（位於 UM home 或 options.home）。 */
export const SCHEDULE_STATUS_FILE = 'schedules-status.json'

/** 單次 PowerShell bridge 的預設上限（20–30 秒之間）。 */
export const SCHEDULE_TIMEOUT_MS = 25_000

/** stdout / stderr 合計最多保留的位元組數。 */
export const SCHEDULE_MAX_OUTPUT_BYTES = 256 * 1024

/** 共享的排程設計。純資料，可在設定頁或測試直接讀。 */
export const SCHEDULE_DESIGN = Object.freeze({
  marker: MANAGED_MARKER,
  taskPath: '\\',
  principal: Object.freeze({ logonType: 'InteractiveToken', runLevel: 'LeastPrivilege' }),
  settings: Object.freeze({
    multipleInstances: 'IgnoreNew',
    startWhenAvailable: true,
    disallowStartIfOnBatteries: false,
    stopIfGoingOnBatteries: false,
    runOnlyIfIdle: false,
    runOnlyIfNetworkAvailable: false,
    wakeToRun: false,
    hidden: false,
    enabled: true,
  }),
  tasks: Object.freeze([
    Object.freeze({
      id: 'renew',
      name: 'UMGenAIProxy-Renew',
      intervalMinutes: 5,
      executionTimeLimitMinutes: 15,
      script: 'um-renew.py',
      extraArguments: Object.freeze([]),
      startDelayMinutes: 1,
    }),
    Object.freeze({
      id: 'models',
      name: 'UMGenAIProxy-Models',
      intervalMinutes: 30,
      executionTimeLimitMinutes: 5,
      script: 'um-models-sync.py',
      extraArguments: Object.freeze(['--auto']),
      startDelayMinutes: 2,
    }),
  ]),
})

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const IN_FLIGHT = new Map()
const OK_TASK_STATUSES = new Set(['created', 'updated', 'noop', 'present', 'removed', 'absent'])

function pluginRootDir() {
  return ROOT_DIR
}

function defaultPython() {
  return detectPython(process.env, { gui: true })
}

function isoMinutes(minutes) {
  return `PT${minutes}M`
}

function normalizeNow(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.getTime()
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return Date.now()
}

function errorRecord(stage, code, message, hresult) {
  const out = { stage, code, message: String(message ?? code) }
  if (hresult !== undefined && hresult !== null) out.hresult = hresult
  return out
}

function errorFrom(err, stage, fallbackCode = 'bridge_error') {
  const code = typeof err?.code === 'string' && err.code !== '' ? err.code : fallbackCode
  const message = String(err?.message || err || code).slice(0, 2000)
  return errorRecord(stage, code, message, err?.hresult)
}

function writeJsonAtomic(file, value) {
  const directory = path.dirname(file)
  fs.mkdirSync(directory, { recursive: true })
  const temporary = path.join(directory, `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`)
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(temporary, file)
  } finally {
    try {
      fs.rmSync(temporary, { force: true })
    } catch {
      /* 清理暫存檔失敗不覆蓋原始錯誤 */
    }
  }
}

/** 狀態檔完整路徑。 */
export function scheduleStatusPath(home = homeDir()) {
  return path.join(home, SCHEDULE_STATUS_FILE)
}

/** PowerShell bridge 腳本路徑（pluginRoot 下有 scripts/）。 */
export function schedulerScriptPath(rootDir = pluginRootDir()) {
  return path.join(rootDir, 'scripts', SCHEDULE_BRIDGE_FILE)
}

/**
 * 純函式：產生兩個要管理的 task spec，不讀寫檔案、不查 Task Scheduler。
 *
 * `python` 未指定時才用 paths.js 的偵測結果；有指定（即使只是 `pythonw.exe`）
 * 就原樣放入 action.execute，交由 reconcileSchedules() 明確回報「不是絕對路徑」。
 *
 * @param {{rootDir?: string, python?: string}} [options]
 * @returns {Array<object>}
 */
export function scheduleSpecs({ rootDir = pluginRootDir(), python } = {}) {
  const root = path.resolve(typeof rootDir === 'string' && rootDir !== '' ? rootDir : pluginRootDir())
  const executable = python === undefined ? defaultPython() : String(python)
  const scriptsDir = path.join(root, 'scripts')
  return SCHEDULE_DESIGN.tasks.map((task) => {
    const scriptPath = path.join(scriptsDir, task.script)
    const extra = task.extraArguments.length > 0 ? ` ${task.extraArguments.join(' ')}` : ''
    const interval = isoMinutes(task.intervalMinutes)
    return {
      id: task.id,
      name: task.name,
      taskPath: SCHEDULE_DESIGN.taskPath,
      fullName: `${SCHEDULE_DESIGN.taskPath}${task.name}`,
      marker: MANAGED_MARKER,
      description: MANAGED_MARKER,
      intervalMinutes: task.intervalMinutes,
      interval,
      executionTimeLimitMinutes: task.executionTimeLimitMinutes,
      executionTimeLimit: isoMinutes(task.executionTimeLimitMinutes),
      rootDir: root,
      scriptPath,
      action: {
        execute: executable,
        arguments: `-B "${scriptPath}"${extra}`,
        workingDirectory: scriptsDir,
      },
      principal: { ...SCHEDULE_DESIGN.principal },
      settings: { ...SCHEDULE_DESIGN.settings },
      trigger: {
        intervalMinutes: task.intervalMinutes,
        repetitionInterval: interval,
        startBoundaryOffsetMinutes: task.startDelayMinutes,
        enabled: true,
      },
    }
  })
}

function formatStartBoundary(date) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function registrationRequest(spec, mode, nowMs) {
  const start = new Date(nowMs + spec.trigger.startBoundaryOffsetMinutes * 60_000)
  return {
    operation: 'register',
    mode,
    marker: MANAGED_MARKER,
    task: {
      name: spec.name,
      taskPath: spec.taskPath,
      intervalMinutes: spec.intervalMinutes,
      executionTimeLimitMinutes: spec.executionTimeLimitMinutes,
      startBoundary: formatStartBoundary(start),
      action: { ...spec.action },
    },
  }
}

function removalRequest(spec) {
  return {
    operation: 'remove',
    marker: MANAGED_MARKER,
    task: { name: spec.name, taskPath: spec.taskPath },
  }
}

function windowsKey(value) {
  const normalized = path.win32.normalize(String(value ?? ''))
  return normalized.replace(/[\\/]+$/, '').toLowerCase() || normalized.toLowerCase()
}

function samePath(left, right) {
  return windowsKey(left) === windowsKey(right)
}

function isOwnedDescription(description) {
  return typeof description === 'string' && description.trim().startsWith(MANAGED_MARKER)
}

function taskEnabled(raw) {
  if (!raw || raw.exists !== true) return false
  if (typeof raw.state === 'string' && raw.state.trim().toLowerCase() === 'disabled') return false
  return raw.enabled !== false
}

function rawActions(raw) {
  return Array.isArray(raw?.actions) ? raw.actions : []
}

function actionMatches(raw, spec) {
  const actions = rawActions(raw)
  if (actions.length !== 1) return false
  const action = actions[0] || {}
  return typeof action.execute === 'string'
    && samePath(action.execute, spec.action.execute)
    && String(action.arguments ?? '') === spec.action.arguments
    && typeof action.workingDirectory === 'string'
    && samePath(action.workingDirectory, spec.action.workingDirectory)
}

function normalizeDuration(value) {
  if (value === null || value === undefined) return null
  const text = String(value)
  const dayTime = /^(\d+)\.(\d{2}):(\d{2}):(\d{2})$/.exec(text)
  if (dayTime) {
    const days = Number(dayTime[1])
    const hours = Number(dayTime[2])
    const minutes = Number(dayTime[3])
    if (days === 0) return `PT${hours}H${minutes}M`
    return `P${days}DT${hours}H${minutes}M`
  }
  const clock = /^(\d+):(\d{2}):(\d{2})$/.exec(text)
  if (clock) {
    const hours = Number(clock[1])
    const minutes = Number(clock[2])
    let result = 'PT'
    if (hours > 0) result += `${hours}H`
    if (minutes > 0 || hours === 0) result += `${minutes}M`
    return result
  }
  return text.toUpperCase()
}

function triggerMatches(raw, spec) {
  const triggers = Array.isArray(raw?.triggers) ? raw.triggers : []
  if (triggers.length !== 1) return false
  const trigger = triggers[0] || {}
  if (trigger.enabled === false) return false
  return normalizeDuration(trigger.repetitionInterval) === spec.trigger.repetitionInterval
}

function settingsMatch(raw, spec) {
  const settings = raw?.settings
  if (!settings || typeof settings !== 'object') return false
  const expected = spec.settings
  return String(settings.multipleInstances ?? '') === expected.multipleInstances
    && settings.startWhenAvailable === expected.startWhenAvailable
    && settings.disallowStartIfOnBatteries === expected.disallowStartIfOnBatteries
    && settings.stopIfGoingOnBatteries === expected.stopIfGoingOnBatteries
    && settings.runOnlyIfIdle === expected.runOnlyIfIdle
    && settings.runOnlyIfNetworkAvailable === expected.runOnlyIfNetworkAvailable
    && settings.wakeToRun === expected.wakeToRun
    && settings.hidden === expected.hidden
    && settings.enabled === expected.enabled
    && normalizeDuration(settings.executionTimeLimit) === spec.executionTimeLimit
}

function principalMatches(raw, spec) {
  const principal = raw?.principal
  if (!principal || typeof principal !== 'object') return false
  return principal.logonType === spec.principal.logonType
    && principal.runLevel === spec.principal.runLevel
    && principal.isCurrentUser === true
}

function matchesDesired(raw, spec) {
  return taskEnabled(raw)
    && actionMatches(raw, spec)
    && triggerMatches(raw, spec)
    && settingsMatch(raw, spec)
    && principalMatches(raw, spec)
}

function scriptReferencedBy(argumentsText) {
  if (typeof argumentsText !== 'string') return null
  const quoted = /(?:^|\s)-B\s+"([^"]+)"/i.exec(argumentsText)
  if (quoted) return quoted[1]
  const bare = /(?:^|\s)-B\s+(\S+)/i.exec(argumentsText)
  return bare ? bare[1] : null
}

/**
 * 一個帶本外掛 marker 的 task 若仍指到另一個「存在中的」插件安裝之 script，
 * 就不能把它改掉：可能同時有 dev checkout / 另一個 profile 的副本。
 * 舊安裝路徑已不存在時則視為升級/搬移，可更新成目前路徑。
 */
function ownedByOtherInstall(raw, spec) {
  const actions = rawActions(raw)
  if (actions.length !== 1) return false
  const referenced = scriptReferencedBy(actions[0]?.arguments)
  if (!referenced) return false
  if (samePath(referenced, spec.scriptPath)) return false
  try {
    return fs.statSync(referenced).isFile()
  } catch {
    return false
  }
}

function normalizeDateValue(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  return value
}

function normalizeResultValue(value) {
  if (value === null || value === undefined || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function baseTask(spec) {
  return {
    id: spec.id,
    name: spec.name,
    taskPath: spec.taskPath,
    intervalMinutes: spec.intervalMinutes,
    status: 'failed',
    owned: false,
    installed: false,
    enabled: false,
    actionMatches: false,
    lastRunAt: null,
    nextRunAt: null,
    lastResult: null,
    error: null,
  }
}

function applyRaw(task, raw, spec) {
  if (!raw || raw.exists !== true) return
  task.installed = true
  task.owned = isOwnedDescription(raw.description)
  task.enabled = taskEnabled(raw)
  task.actionMatches = actionMatches(raw, spec)
  task.lastRunAt = normalizeDateValue(raw.lastRunAt)
  task.nextRunAt = normalizeDateValue(raw.nextRunAt)
  task.lastResult = normalizeResultValue(raw.lastResult)
}

function conflictMessage(spec) {
  return `Task ${spec.taskPath}${spec.name} already exists without the plugin ownership marker; left unchanged.`
}

function otherInstallMessage(spec) {
  return `Task ${spec.taskPath}${spec.name} is owned by another still-present plugin installation; left unchanged.`
}

/**
 * 執行一次 PowerShell bridge 呼叫，把 protocol 層錯誤正規化成帶 code 的 Error。
 * runner 可以是注入的 async function（測試）或 createSchedulerRunner() 的回傳值。
 */
async function callBridge(runner, request) {
  const response = await runner(request)
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    const error = new Error('Task Scheduler bridge returned an invalid response')
    error.code = 'invalid_response'
    throw error
  }
  if (response.ok === false) {
    const detail = response.error && typeof response.error === 'object' ? response.error : {}
    const error = new Error(typeof detail.message === 'string' && detail.message !== '' ? detail.message : 'Task Scheduler bridge failed')
    error.code = typeof detail.code === 'string' && detail.code !== '' ? detail.code : 'bridge_error'
    if (detail.hresult !== undefined) error.hresult = detail.hresult
    throw error
  }
  return response
}

function preflightError(spec) {
  const python = spec.action.execute
  if (typeof python !== 'string' || python.trim() === '') {
    return errorRecord('validate', 'python_missing', 'Python executable is not configured; no scheduled task was changed.')
  }
  if (!path.isAbsolute(python)) {
    return errorRecord(
      'validate',
      'python_not_absolute',
      `Python executable must be an absolute path (received ${JSON.stringify(python)}); no scheduled task was changed.`,
    )
  }
  try {
    if (!fs.statSync(python).isFile()) {
      return errorRecord('validate', 'python_not_found', `Python executable is not a file: ${python}`)
    }
  } catch {
    return errorRecord('validate', 'python_not_found', `Python executable does not exist: ${python}`)
  }
  try {
    if (!fs.statSync(spec.scriptPath).isFile()) {
      return errorRecord('validate', 'script_missing', `Scheduled script does not exist: ${spec.scriptPath}`)
    }
  } catch {
    return errorRecord('validate', 'script_missing', `Scheduled script does not exist: ${spec.scriptPath}`)
  }
  return null
}

function summarize(tasks) {
  if (tasks.length === 0) return 'failed'
  if (tasks.some((task) => task.status === 'failed')) return 'failed'
  if (tasks.some((task) => !OK_TASK_STATUSES.has(task.status))) return 'attention'
  return 'ok'
}

/** 把 bridge 的 inspect 回應變成 name → raw task 的 Map，形狀不對時回傳 null。 */
function rawTaskMap(response) {
  if (!Array.isArray(response?.tasks)) return null
  const map = new Map()
  for (const task of response.tasks) {
    if (task && typeof task === 'object' && typeof task.name === 'string') map.set(task.name, task)
  }
  return map
}

function rawForSpec(rawMap, spec) {
  const raw = rawMap.get(spec.name)
  if (!raw || typeof raw !== 'object') return { name: spec.name, taskPath: spec.taskPath, exists: false }
  return raw.exists === true ? raw : { ...raw, name: spec.name, taskPath: spec.taskPath, exists: false }
}

async function runReconcile(ctx) {
  const { home, action, platform, nowMs, runner } = ctx
  const status = {
    platform,
    ok: false,
    state: 'failed',
    action,
    checkedAt: nowMs,
    tasks: [],
    error: null,
  }

  const finish = async () => {
    status.state = status.state === 'unsupported_platform' ? 'unsupported_platform' : summarize(status.tasks)
    if (status.state === 'unsupported_platform') status.ok = false
    else status.ok = status.state === 'ok'
    try {
      writeJsonAtomic(scheduleStatusPath(home), status)
    } catch (err) {
      status.ok = false
      status.state = 'failed'
      status.error = errorRecord(
        'persist',
        'persist_failed',
        `${typeof err?.code === 'string' ? `${err.code}: ` : ''}${String(err?.message || err)}`.slice(0, 2000),
      )
    }
    return status
  }

  if (platform !== 'win32') {
    status.state = 'unsupported_platform'
    status.error = errorRecord('platform', 'unsupported_platform', 'Scheduled task management is only supported on Windows.')
    status.tasks = SCHEDULE_DESIGN.tasks.map((task) => ({
      id: task.id,
      name: task.name,
      taskPath: SCHEDULE_DESIGN.taskPath,
      intervalMinutes: task.intervalMinutes,
      status: 'unsupported_platform',
      owned: false,
      installed: false,
      enabled: false,
      actionMatches: false,
      lastRunAt: null,
      nextRunAt: null,
      lastResult: null,
      error: status.error,
    }))
    return finish()
  }

  if (!['ensure', 'inspect', 'remove'].includes(action)) {
    status.error = errorRecord('validate', 'invalid_action', `Unknown schedule action: ${action}`)
    status.tasks = SCHEDULE_DESIGN.tasks.map((task) => ({
      id: task.id,
      name: task.name,
      taskPath: SCHEDULE_DESIGN.taskPath,
      intervalMinutes: task.intervalMinutes,
      status: 'failed',
      owned: false,
      installed: false,
      enabled: false,
      actionMatches: false,
      lastRunAt: null,
      nextRunAt: null,
      lastResult: null,
      error: status.error,
    }))
    return finish()
  }

  let specs
  try {
    specs = scheduleSpecs({
      rootDir: ctx.rootDir,
      python: ctx.python === undefined ? undefined : ctx.python,
    })
  } catch (err) {
    status.error = errorFrom(err, 'validate', 'invalid_options')
    status.tasks = SCHEDULE_DESIGN.tasks.map((task) => ({
      id: task.id,
      name: task.name,
      taskPath: SCHEDULE_DESIGN.taskPath,
      intervalMinutes: task.intervalMinutes,
      status: 'failed',
      owned: false,
      installed: false,
      enabled: false,
      actionMatches: false,
      lastRunAt: null,
      nextRunAt: null,
      lastResult: null,
      error: status.error,
    }))
    return finish()
  }

  if (typeof runner !== 'function') {
    status.error = errorRecord('query', 'runner_missing', 'No Task Scheduler runner is available.')
    status.tasks = specs.map((spec) => ({ ...baseTask(spec), error: status.error }))
    return finish()
  }

  // ensure 才需要驗證 Python / scripts；inspect 與 remove 只讀或移除既有 task。
  const invalid = new Map()
  if (action === 'ensure') {
    for (const spec of specs) {
      const problem = preflightError(spec)
      if (problem) invalid.set(spec.id, problem)
    }
    if (invalid.size === specs.length) {
      status.tasks = specs.map((spec) => ({ ...baseTask(spec), error: invalid.get(spec.id) }))
      return finish()
    }
  }

  let rawMap
  try {
    const response = await callBridge(runner, {
      operation: 'inspect',
      tasks: specs.map((spec) => ({ name: spec.name, taskPath: spec.taskPath })),
    })
    rawMap = rawTaskMap(response)
    if (!rawMap) {
      const error = new Error('Task Scheduler bridge returned an invalid inspect result')
      error.code = 'invalid_response'
      throw error
    }
  } catch (err) {
    const failure = errorFrom(err, 'query', 'query_failed')
    status.error = failure
    status.tasks = specs.map((spec) => {
      const task = baseTask(spec)
      if (invalid.has(spec.id)) {
        task.error = invalid.get(spec.id)
      } else {
        task.error = failure
      }
      return task
    })
    return finish()
  }

  for (const spec of specs) {
    const task = baseTask(spec)

    if (invalid.has(spec.id)) {
      task.error = invalid.get(spec.id)
      status.tasks.push(task)
      continue
    }

    let raw = rawForSpec(rawMap, spec)
    applyRaw(task, raw, spec)

    if (raw.exists !== true) {
      if (action === 'inspect') {
        task.status = 'missing'
        status.tasks.push(task)
        continue
      }
      if (action === 'remove') {
        task.status = 'absent'
        status.tasks.push(task)
        continue
      }

      // ensure：不存在 → 建立（絕不帶 -Force）
      try {
        await callBridge(runner, registrationRequest(spec, 'create', nowMs))
        task.status = 'created'
        task.owned = true
        task.installed = true
        task.enabled = true
        task.actionMatches = true
        task.lastRunAt = null
        task.nextRunAt = null
        task.lastResult = null
        task.error = null
      } catch (err) {
        if (err?.code === 'already_exists') {
          // 另一個 DSH process 同時建立了：重新查一次再判定，不盲目覆寫。
          try {
            const again = await callBridge(runner, {
              operation: 'inspect',
              tasks: [{ name: spec.name, taskPath: spec.taskPath }],
            })
            const againMap = rawTaskMap(again)
            const found = againMap ? rawForSpec(againMap, spec) : null
            if (found && found.exists === true) {
              raw = found
              applyRaw(task, raw, spec)
              if (!task.owned) {
                task.status = 'conflict_external'
                task.error = errorRecord('ownership', 'conflict_external', conflictMessage(spec))
              } else if (ownedByOtherInstall(raw, spec)) {
                task.status = 'owned_by_other_install'
                task.error = errorRecord('ownership', 'owned_by_other_install', otherInstallMessage(spec))
              } else if (!taskEnabled(raw)) {
                task.status = 'disabled_by_user'
              } else if (matchesDesired(raw, spec)) {
                task.status = 'present'
              } else {
                task.status = 'failed'
                task.error = errorFrom(err, 'register', 'register_failed')
              }
              status.tasks.push(task)
              continue
            }
          } catch {
            /* 重查失敗就回報原本的 register 錯誤 */
          }
        }
        task.status = 'failed'
        task.error = errorFrom(err, 'register', 'register_failed')
      }
      status.tasks.push(task)
      continue
    }

    // 到這裡 raw.exists === true。
    if (!task.owned) {
      task.status = 'conflict_external'
      task.error = errorRecord('ownership', 'conflict_external', conflictMessage(spec))
      status.tasks.push(task)
      continue
    }

    const foreign = ownedByOtherInstall(raw, spec)

    if (action === 'remove') {
      if (foreign) {
        task.status = 'owned_by_other_install'
        task.error = errorRecord('ownership', 'owned_by_other_install', otherInstallMessage(spec))
        status.tasks.push(task)
        continue
      }
      try {
        await callBridge(runner, removalRequest(spec))
        task.status = 'removed'
        task.owned = false
        task.installed = false
        task.enabled = false
        task.actionMatches = false
        task.lastRunAt = null
        task.nextRunAt = null
        task.lastResult = null
        task.error = null
      } catch (err) {
        task.status = 'failed'
        task.error = errorFrom(err, 'remove', 'remove_failed')
      }
      status.tasks.push(task)
      continue
    }

    // 使用者手動停用（含 disabled 的 owned task）：只回報，絕不自動重新啟用或改寫。
    if (!taskEnabled(raw)) {
      task.status = 'disabled_by_user'
      task.error = null
      status.tasks.push(task)
      continue
    }

    if (foreign) {
      task.status = 'owned_by_other_install'
      task.error = errorRecord('ownership', 'owned_by_other_install', otherInstallMessage(spec))
      status.tasks.push(task)
      continue
    }

    const desired = matchesDesired(raw, spec)
    if (action === 'inspect') {
      task.status = desired ? 'present' : 'update_required'
      task.error = null
      status.tasks.push(task)
      continue
    }

    // action === 'ensure'
    if (desired) {
      task.status = 'noop'
      task.error = null
      status.tasks.push(task)
      continue
    }

    try {
      await callBridge(runner, registrationRequest(spec, 'update', nowMs))
      task.status = 'updated'
      task.owned = true
      task.installed = true
      task.enabled = true
      task.actionMatches = true
      task.lastRunAt = null
      task.nextRunAt = null
      task.lastResult = null
      task.error = null
    } catch (err) {
      task.status = 'failed'
      task.error = errorFrom(err, 'register', 'register_failed')
    }
    status.tasks.push(task)
  }

  return finish()
}

function notify(options, status) {
  if (typeof options.onChange === 'function') {
    try {
      options.onChange(status)
    } catch {
      /* 回呼失敗不影響 reconcile 結果 */
    }
  }
  const logger = options.logger
  if (!logger) return
  const changed = status.tasks.some((task) => ['created', 'updated', 'removed'].includes(task.status))
  const failed = status.state === 'failed' || status.state === 'attention' || status.state === 'unsupported_platform'
  const message = `dsh-um-proxy-ondemand: schedules ${status.action || ''} ${status.state}`
    + (status.error?.message ? ` (${status.error.message})` : '')
  try {
    if (typeof logger === 'function') {
      if (changed || failed) logger(message)
    } else if (failed && typeof logger.warn === 'function') {
      logger.warn(message)
    } else if (changed && typeof logger.info === 'function') {
      logger.info(message)
    }
  } catch {
    /* 記錄失敗不影響結果 */
  }
}

/**
 * 查詢 / 確保 / 移除兩個 task。失敗不丟出，一律回傳結構化 status。
 *
 * 同一個 home + action 的並發呼叫共享一次 reconcile（single-flight）；
 * 每個呼叫者自己的 onChange / logger 仍會在其 Promise 完成後被通知。
 *
 * @param {object} [options]
 * @param {string} [options.home] UM home（預設 UM_OPENCODE_HOME 或 ~/.um-opencode）
 * @param {string} [options.rootDir] 插件根目錄（scripts/ 的上一層）
 * @param {string} [options.python] 要寫進 scheduled action 的 Python 絕對路徑
 * @param {'ensure'|'remove'|'inspect'} [options.action]
 * @param {Function} [options.runner] async (request) => structured response（測試注入）
 * @param {number} [options.timeoutMs] 預設 runner 的 timeout（預設 25 秒）
 * @param {number|string|Date} [options.now] 測試用時間覆寫
 * @param {string} [options.platform] 測試用平台覆寫（預設 process.platform）
 * @param {(status: object) => void} [options.onChange]
 * @param {object|Function} [options.logger]
 * @returns {Promise<object>}
 *
 * 回傳 status 形狀：
 *   {
 *     platform: 'win32' | string,
 *     ok: boolean,                 // 只有 state === 'ok' 才為 true
 *     state: 'ok' | 'attention' | 'failed' | 'unsupported_platform',
 *     action: 'ensure' | 'inspect' | 'remove',
 *     checkedAt: number,           // ms epoch
 *     error: null | { stage, code, message, hresult? },
 *     tasks: [{
 *       id, name, taskPath, intervalMinutes,
 *       status, owned, installed, enabled, actionMatches,
 *       lastRunAt, nextRunAt, lastResult, error
 *     }]
 *   }
 *
 * task.status：
 *   ensure  → created / updated / noop / present（建立競速後確認）/
 *             disabled_by_user / conflict_external / owned_by_other_install /
 *             failed
 *   inspect → present / update_required / missing / disabled_by_user /
 *             conflict_external / owned_by_other_install / failed
 *   remove  → removed / absent / conflict_external / owned_by_other_install /
 *             failed
 *   所有 action 在非 Windows 都是 unsupported_platform。
 * `disabled_by_user`、`conflict_external`、`owned_by_other_install`、`missing`、
 * `update_required` 都是「需要人看一眼」的 attention（不是 throw，也不是自動修正）。
 * `onChange(status)` 在狀態寫檔完成後呼叫；`logger` 接受 {info,warn} 或函式。
 * 寫檔失敗會把 status 改成 failed / error.stage='persist' 再回傳。
 */
export function reconcileSchedules(options = {}) {
  const safeOptions = options && typeof options === 'object' ? options : {}
  const action = typeof safeOptions.action === 'string' && safeOptions.action !== '' ? safeOptions.action : 'ensure'
  const home = path.resolve(
    typeof safeOptions.home === 'string' && safeOptions.home.trim() !== '' ? safeOptions.home : homeDir(),
  )
  const platform = typeof safeOptions.platform === 'string' ? safeOptions.platform : process.platform
  const nowMs = normalizeNow(safeOptions.now)
  const rootDir = typeof safeOptions.rootDir === 'string' && safeOptions.rootDir !== ''
    ? safeOptions.rootDir
    : pluginRootDir()
  let runner = safeOptions.runner
  if (runner === undefined) {
    runner = createSchedulerRunner({
      rootDir,
      timeoutMs: safeOptions.timeoutMs,
    })
  }

  const key = `${process.platform === 'win32' ? home.toLowerCase() : home}\u0000${action}`
  let shared = IN_FLIGHT.get(key)
  if (!shared) {
    shared = runReconcile({
      home,
      rootDir,
      python: safeOptions.python,
      action,
      platform,
      nowMs,
      runner,
    }).catch((err) => {
      // runReconcile 本身已捕捉操作錯誤；這是額外保險，保證 API 不 reject。
      const failure = errorFrom(err, 'internal', 'internal_error')
      return {
        platform,
        ok: false,
        state: 'failed',
        action,
        checkedAt: nowMs,
        tasks: SCHEDULE_DESIGN.tasks.map((task) => ({
          id: task.id,
          name: task.name,
          taskPath: SCHEDULE_DESIGN.taskPath,
          intervalMinutes: task.intervalMinutes,
          status: 'failed',
          owned: false,
          installed: false,
          enabled: false,
          actionMatches: false,
          lastRunAt: null,
          nextRunAt: null,
          lastResult: null,
          error: failure,
        })),
        error: failure,
      }
    })
    const tracked = shared.finally(() => {
      if (IN_FLIGHT.get(key) === tracked) IN_FLIGHT.delete(key)
    })
    IN_FLIGHT.set(key, tracked)
    shared = tracked
  }
  return shared.then((status) => {
    notify(safeOptions, status)
    return status
  })
}

/** 確保兩個排程存在且符合設計；錯誤在 status.tasks[].error。 */
export function ensureSchedules(options = {}) {
  return reconcileSchedules({ ...options, action: 'ensure' })
}

/** 只移除有本外掛 marker 的 task；回傳 status（含 removed / absent）。 */
export function removeSchedules(options = {}) {
  return reconcileSchedules({ ...options, action: 'remove' })
}

/** 唯讀檢查；不建立、不更新、不刪除任何 task。 */
export function inspectSchedules(options = {}) {
  return reconcileSchedules({ ...options, action: 'inspect' })
}

/**
 * 同步讀取上次 reconcile 的狀態（不 spawn、不查 Task Scheduler）。
 * 檔案不存在或不是合法物件時回傳 null。
 */
export function readScheduleStatus(home = homeDir()) {
  try {
    const parsed = JSON.parse(fs.readFileSync(scheduleStatusPath(home), 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed
  } catch {
    return null
  }
}

/**
 * PowerShell bridge 的錯誤。
 */
export class ScheduleBridgeError extends Error {
  constructor(code, message, extra = {}) {
    super(message)
    this.name = 'ScheduleBridgeError'
    this.code = code
    if (extra && extra.hresult !== undefined) this.hresult = extra.hresult
  }
}

/**
 * 建立預設 runner：spawn powershell.exe -File scripts/um-scheduled-tasks.ps1，
 * 把 JSON 經 stdin 傳入、從 stdout 讀結構化 JSON。不使用 cmd.exe、不拼 shell 字串。
 *
 * 所有等待都有 timeout（預設 25 秒）；超時、輸出超過上限、spawn 失敗、非 JSON
 * 都會 kill child 並以 ScheduleBridgeError（code = timeout / output_limit /
 * spawn_failed / exit_error / invalid_json）拒絕。stdout/stderr 合計最多
 * maxOutputBytes bytes，錯誤訊息只保留截斷後的一段。
 *
 * 測試可注入 spawnImpl（只需要 child_process.spawn 的介面）。
 */
export function createSchedulerRunner({
  rootDir = pluginRootDir(),
  scriptPath = schedulerScriptPath(rootDir),
  timeoutMs = SCHEDULE_TIMEOUT_MS,
  maxOutputBytes = SCHEDULE_MAX_OUTPUT_BYTES,
  spawnImpl = spawn,
} = {}) {
  const limit = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : SCHEDULE_TIMEOUT_MS
  const maxBytes = Number.isFinite(Number(maxOutputBytes)) && Number(maxOutputBytes) > 0
    ? Number(maxOutputBytes)
    : SCHEDULE_MAX_OUTPUT_BYTES
  const bridge = path.resolve(scriptPath)

  return function runSchedulerBridge(request) {
    return new Promise((resolve, reject) => {
      let child
      try {
        child = spawnImpl('powershell.exe', [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          bridge,
        ], {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        })
      } catch (err) {
        reject(new ScheduleBridgeError('spawn_failed', `Cannot start powershell.exe: ${err?.message || err}`))
        return
      }
      if (!child || typeof child.on !== 'function') {
        reject(new ScheduleBridgeError('spawn_failed', 'Cannot start powershell.exe: invalid child process'))
        return
      }

      let settled = false
      let totalBytes = 0
      const stdoutChunks = []
      const stderrChunks = []
      let timer = null

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
      }
      const killChild = () => {
        try {
          child.kill()
        } catch {
          /* 已結束 */
        }
      }
      const fail = (code, message) => {
        if (settled) return
        settled = true
        cleanup()
        killChild()
        reject(new ScheduleBridgeError(code, String(message).slice(0, 4000)))
      }
      const succeed = (value) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      }

      timer = setTimeout(() => {
        fail('timeout', `Task Scheduler bridge timed out after ${limit} ms`)
      }, limit)

      child.on('error', (err) => {
        fail('spawn_failed', `Cannot start powershell.exe: ${err?.message || err}`)
      })
      child.stdout?.on('data', (chunk) => {
        if (settled) return
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
        totalBytes += buffer.length
        if (totalBytes > maxBytes) {
          fail('output_limit', `Task Scheduler bridge output exceeded ${maxBytes} bytes`)
          return
        }
        stdoutChunks.push(buffer)
      })
      child.stderr?.on('data', (chunk) => {
        if (settled) return
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
        totalBytes += buffer.length
        if (totalBytes > maxBytes) {
          fail('output_limit', `Task Scheduler bridge output exceeded ${maxBytes} bytes`)
          return
        }
        stderrChunks.push(buffer)
      })

      child.on('close', (code, signal) => {
        if (settled) return
        cleanup()
        const stdout = Buffer.concat(stdoutChunks).toString('utf8').replace(/^\uFEFF/, '').trim()
        const stderr = Buffer.concat(stderrChunks).toString('utf8').trim()
        if (stdout === '') {
          settled = true
          reject(new ScheduleBridgeError(
            code === 0 ? 'invalid_json' : 'exit_error',
            `Task Scheduler bridge exited ${code ?? 'null'}${signal ? ` (${signal})` : ''}`
              + `${stderr ? `: ${stderr.slice(-2000)}` : ' with no output'}`,
          ))
          return
        }
        let parsed
        try {
          parsed = JSON.parse(stdout)
        } catch (err) {
          settled = true
          reject(new ScheduleBridgeError(
            'invalid_json',
            `Task Scheduler bridge returned invalid JSON${code !== 0 ? ` (exit ${code})` : ''}`
              + `${stderr ? `: ${stderr.slice(-1000)}` : ''}`
              + ` [${String(err?.message || err).slice(0, 200)}]`,
          ))
          return
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          settled = true
          reject(new ScheduleBridgeError('invalid_json', 'Task Scheduler bridge returned a non-object JSON response'))
          return
        }
        if (code !== 0 && parsed.ok !== false) {
          settled = true
          reject(new ScheduleBridgeError(
            'exit_error',
            `Task Scheduler bridge exited ${code}${signal ? ` (${signal})` : ''}${stderr ? `: ${stderr.slice(-2000)}` : ''}`,
          ))
          return
        }
        settled = true
        resolve(parsed)
      })

      child.stdin?.on('error', () => {
        /* 子行程提早結束時 EPIPE 由 close/error 處理 */
      })
      try {
        child.stdin.end(JSON.stringify(request), 'utf8')
      } catch (err) {
        fail('spawn_failed', `Cannot write to powershell.exe: ${err?.message || err}`)
      }
    })
  }
}
