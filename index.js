// 峰谷调度 — Host half (runs in the DSH Host process, never in the browser).
//
// Responsibilities:
//   * own the durable waiting queue (JSON file under $DSH_HOME)
//   * answer the Web panel through one loopback HTTP route
//   * dispatch queued prompts only inside the configured valley window, using
//     the official session controller (which resumes a cold session first)
//
// The Client half (client.js) only decides whether a composer submission should
// be intercepted and renders the dock/drawer; both sides talk over /peak-valley-scheduler/api.

import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  DEFAULT_SCHEDULE,
  dateKey,
  humanDuration,
  isActive,
  normalizeSchedule,
  normalizeWindows,
  scheduleState,
  timeParts,
} from './lib/window.js'

const ROUTE = '/peak-valley-scheduler/api'
const QUEUE_DIR_NAME = 'peak-valley'
const MAX_ITEMS = 300
const PREVIEW_CHARS = 200
const MAX_TEXT_CHARS = 20000

/**
 * Host services that must be ready before apply() runs.
 * Without this the loader calls apply() first and reading `ctx.webServer`
 * throws, which leaves the fiber in the `failed` phase and drops the route.
 */
export const inject = ['webServer', 'sessionController', 'timer']

/** Host-side defaults; every key can be overridden by the bundle patch. */
const DEFAULTS = Object.freeze({
  timeZone: DEFAULT_SCHEDULE.timeZone,
  windows: DEFAULT_SCHEDULE.windows,
  calendar: DEFAULT_SCHEDULE.calendar,
  pollSeconds: 20,
  maxConcurrent: 1,
  dispatchTimeoutSeconds: 1800,
  armed: true,
})

const CALENDAR_REFRESH_MS = 6 * 60 * 60 * 1000

function dataDir() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, QUEUE_DIR_NAME)
}

function queuePath() {
  return join(dataDir(), 'queue.json')
}

function writeAtomic(file, payload) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8')
  renameSync(tmp, file)
}

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

/**
 * Load the persisted queue. A stale `dispatching` row (process died mid-send)
 * becomes `queued` again: at-least-once delivery is safer than silently losing
 * a prompt the user wrote.
 */
function loadQueue() {
  const stored = readJsonFile(queuePath(), undefined)
  const items = Array.isArray(stored?.items) ? stored.items : []
  for (const item of items) {
    if (item?.status === 'dispatching') item.status = 'queued'
  }
  return items
}

function previewOf(text) {
  const flat = String(text).replace(/\s+/g, ' ').trim()
  return flat.length <= PREVIEW_CHARS ? flat : `${flat.slice(0, PREVIEW_CHARS - 1)}…`
}

function normalizeStatus(item) {
  const status = item?.status
  return status === 'queued' || status === 'dispatching' || status === 'done' || status === 'failed' || status === 'cancelled'
    ? status
    : 'queued'
}

function asText(value, max = MAX_TEXT_CHARS) {
  if (typeof value !== 'string') return ''
  const text = value.replace(/\u0000/g, '')
  return text.length > max ? text.slice(0, max) : text
}

/**
 * Host plugin entry: the Loader calls this once the injected services exist.
 * @param ctx - Host context with webServer / sessionController / timer.
 * @param config - patch row config merged with DEFAULTS.
 */
export function apply(ctx, config) {
  /** @type {typeof DEFAULTS} */
  const settings = { ...DEFAULTS, ...(config ?? {}) }
  const items = loadQueue()
  const activeSessions = new Set()
  let disposed = false

  const save = () => {
    // Trim in memory as well, so a long-running Host does not accumulate history
    // beyond the 300 rows the file is allowed to keep.
    if (items.length > MAX_ITEMS) items.splice(0, items.length - MAX_ITEMS)
    writeAtomic(queuePath(), { version: 1, savedAt: Date.now(), items })
  }

  const scheduleNow = (at = Date.now()) => scheduleState(settings, at)

  const calendarSummary = () => {
    const calendar = normalizeSchedule(settings).calendar
    return {
      mode: calendar.mode,
      url: calendar.url,
      holidays: calendar.holidays,
      workdays: calendar.workdays,
      updatedAt: calendar.updatedAt,
      lastError: calendar.lastError,
    }
  }

  const counts = () => {
    const tally = { queued: 0, dispatching: 0, done: 0, failed: 0, cancelled: 0 }
    for (const item of items) {
      item.status = normalizeStatus(item)
      tally[item.status] += 1
    }
    return tally
  }

  const publicItem = (item) => ({
    id: item.id,
    sessionId: item.sessionId,
    sessionTitle: item.sessionTitle ?? null,
    preview: item.preview ?? previewOf(item.text ?? ''),
    text: item.text ?? '',
    createdAt: item.createdAt,
    status: normalizeStatus(item),
    dispatchedAt: item.dispatchedAt ?? null,
    finishedAt: item.finishedAt ?? null,
    error: item.error ?? null,
    attempts: item.attempts ?? 0,
  })

  const snapshot = () => {
    const window = scheduleNow()
    const schedule = normalizeSchedule(settings)
    return {
      ok: true,
      armed: settings.armed === true,
      config: {
        timeZone: schedule.timeZone,
        windows: schedule.windows,
        calendar: calendarSummary(),
        pollSeconds: Number(settings.pollSeconds) || DEFAULTS.pollSeconds,
        maxConcurrent: Number(settings.maxConcurrent) || DEFAULTS.maxConcurrent,
      },
      window: {
        ...window,
        msToEndLabel: window.isValley ? humanDuration(window.msToEnd) : null,
        msToStartLabel: !window.isValley ? humanDuration(window.msToStart) : null,
        nextStartLabel: window.nextStart?.at ?? null,
        now: timeParts(schedule.timeZone),
      },
      counts: counts(),
      items: items.map(publicItem),
    }
  }

  function enqueue(input) {
    const text = asText(input?.text)
    if (text.trim() === '') throw new Error('文本为空，未加入队列')
    const sessionId = typeof input?.sessionId === 'string' ? input.sessionId : ''
    if (sessionId === '') throw new Error('缺少会话 id，未加入队列')
    const item = {
      id: randomUUID(),
      sessionId,
      sessionTitle: typeof input?.sessionTitle === 'string' && input.sessionTitle.trim() !== ''
        ? asText(input.sessionTitle, 120)
        : null,
      text,
      preview: previewOf(text),
      createdAt: Date.now(),
      status: 'queued',
      attempts: 0,
    }
    items.push(item)
    save()
    return item
  }

  /**
   * 删除一条。语义上要「点一次就消失」，所以：
   * - 已经派发中的不报错，标记 cancelled（派发结果落地时改为已取消）；
   * - 已经不存在的（重复点击、状态过期）返回 null，由调用方按成功处理。
   */
  function removeItem(id) {
    const index = items.findIndex((item) => item.id === id)
    if (index < 0) return null
    const item = items[index]
    if (item.status === 'dispatching') {
      item.cancelled = true
      item.status = 'cancelled'
      item.finishedAt = Date.now()
      save()
      return item
    }
    items.splice(index, 1)
    save()
    return item
  }

  function normalizeDateList(value) {
    const year = dateKey(settings.timeZone).slice(0, 4)
    const list = Array.isArray(value) ? value : []
    const out = new Set()
    for (const raw of list) {
      const text = String(raw).trim()
      if (/^\d{4}-\d{2}-\d{2}$/.test(text)) out.add(text)
      else if (/^\d{2}-\d{2}$/.test(text)) out.add(`${year}-${text}`)
    }
    return [...out]
  }

  function applyConfig(input) {
    const patch = input && typeof input === 'object' ? input : {}
    if (patch.timeZone !== undefined) {
      if (typeof patch.timeZone !== 'string' || patch.timeZone.trim() === '') throw new Error('时区不能为空')
      try {
        new Intl.DateTimeFormat('en-GB', { timeZone: patch.timeZone }).format(new Date())
      } catch {
        throw new Error(`无法识别时区：${patch.timeZone}`)
      }
      settings.timeZone = patch.timeZone
    }
    if (patch.windows !== undefined) {
      const windows = patch.windows && typeof patch.windows === 'object' ? patch.windows : {}
      const working = normalizeWindows(windows.working)
      const holiday = normalizeWindows(windows.holiday)
      if (working.length === 0 && holiday.length === 0) throw new Error('工作日和节假日至少要各有一段谷时')
      settings.windows = { working, holiday }
    }
    if (patch.calendar !== undefined) {
      const calendar = patch.calendar && typeof patch.calendar === 'object' ? patch.calendar : {}
      const next = { ...normalizeSchedule(settings).calendar }
      if (calendar.mode !== undefined) next.mode = calendar.mode === 'manual' ? 'manual' : 'auto'
      if (calendar.url !== undefined) {
        if (typeof calendar.url !== 'string' || calendar.url.trim() === '') throw new Error('日历接口地址不能为空')
        next.url = calendar.url.trim()
      }
      if (calendar.holidays !== undefined) next.holidays = normalizeDateList(calendar.holidays)
      if (calendar.workdays !== undefined) next.workdays = normalizeDateList(calendar.workdays)
      settings.calendar = next
      if (next.mode === 'auto' && calendar.refresh !== false) void refreshCalendar('config')
    }
    const probe = scheduleState(settings)
    if (!probe.valid) throw new Error('谷时窗口无效')
    saveSettings()
    return probe
  }

  function saveSettings() {
    try {
      writeAtomic(join(dataDir(), 'settings.json'), {
        version: 2,
        timeZone: settings.timeZone,
        windows: settings.windows,
        calendar: settings.calendar,
        armed: settings.armed === true,
      })
    } catch {
      // A read-only home must not break the panel; the in-memory value still applies.
    }
  }

  function restoreSettings() {
    const stored = readJsonFile(join(dataDir(), 'settings.json'), undefined)
    if (stored === undefined || typeof stored !== 'object') return
    if (typeof stored.timeZone === 'string' && stored.timeZone.trim() !== '') settings.timeZone = stored.timeZone
    if (stored.windows && typeof stored.windows === 'object') {
      const schedule = normalizeSchedule(stored)
      settings.windows = schedule.windows
      settings.calendar = schedule.calendar
    } else if (typeof stored.valleyStart === 'string' && typeof stored.valleyEnd === 'string') {
      // v1 单窗口配置迁移：工作日照搬，节假日同窗口（用户后续可在面板里分开改）。
      const legacy = normalizeWindows([{ start: stored.valleyStart, end: stored.valleyEnd }])
      if (legacy.length > 0) settings.windows = { working: legacy, holiday: legacy }
    }
    // 旧版本默认数据源（timor.tech）已不可达，升级时替换为当前默认源。
    if (typeof settings.calendar?.url === 'string' && settings.calendar.url.includes('timor.tech')) {
      settings.calendar = { ...settings.calendar, url: DEFAULT_SCHEDULE.calendar.url, lastError: null }
    }
    if (typeof stored.armed === 'boolean') settings.armed = stored.armed
  }

  function setArmed(armed) {
    settings.armed = armed === true
    saveSettings()
    return settings.armed
  }

  /** Dispatch one item through the official session controller (resumes cold sessions). */
  async function dispatchItem(item) {
    item.status = 'dispatching'
    item.attempts = (item.attempts ?? 0) + 1
    item.dispatchedAt = Date.now()
    item.error = null
    save()
    activeSessions.add(item.sessionId)
    try {
      const timeout = Math.max(30, Number(settings.dispatchTimeoutSeconds) || DEFAULTS.dispatchTimeoutSeconds) * 1000
      await ctx.sessionController.prompt(
        {
          requestId: randomUUID(),
          sessionId: item.sessionId,
          mode: 'queue',
          content: [{ type: 'text', text: item.text }],
          clientTimeZone: settings.timeZone,
        },
        AbortSignal.timeout(timeout),
      )
      item.status = 'done'
      item.finishedAt = Date.now()
    } catch (error) {
      item.status = 'failed'
      item.finishedAt = Date.now()
      item.error = describeError(error)
    } finally {
      // 派发途中被用户删除：无论结果如何都落到「已取消」，不再回显成已完成。
      if (item.cancelled === true) {
        item.status = 'cancelled'
        item.error = null
      }
      activeSessions.delete(item.sessionId)
      save()
    }
  }

  function describeError(error) {
    if (error?.name === 'TimeoutError') return '派发超时，会话没有响应'
    const message = typeof error?.message === 'string' ? error.message : String(error)
    const code = typeof error?.code === 'string' ? error.code : undefined
    if (code === 'session/not-found') return '会话不存在或已删除'
    return message
  }

  function tracePath() {
    return join(dataDir(), 'trace.log')
  }

  /** Keep the diagnostic log bounded: one generation of 4 MB is enough for debugging. */
  function rotateTraceLog() {
    try {
      if (statSync(tracePath()).size > 4 * 1024 * 1024) renameSync(tracePath(), `${tracePath()}.1`)
    } catch {
      // No log yet (or no permission) — nothing to rotate.
    }
  }

  function traceEvent(entry) {
    try {
      const line = `${new Date().toISOString()} ${JSON.stringify(entry)}\n`
      appendFileSync(tracePath(), line, 'utf8')
    } catch {
      // tracing must never break the request
    }
  }

  /**
   * 解析假期接口返回。兼容三种形状：
   *   { holidays: ['2026-01-01'], workdays: [...] }                            （通用）
   *   { holiday: { '01-01': { holiday: true }, '01-04': { holiday: false } } } （timor.tech）
   *   { days: [{ date: '2026-01-01', isOffDay: true }] }                        （holiday-cn）
   */
  function parseCalendarPayload(data, year) {
    const holidays = new Set()
    const workdays = new Set()
    const add = (set, raw) => {
      const text = String(raw).trim()
      if (/^\d{4}-\d{2}-\d{2}$/.test(text)) set.add(text)
      else if (/^\d{1,2}-\d{1,2}$/.test(text)) {
        const [m, d] = text.split('-')
        set.add(`${year}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`)
      }
    }
    if (Array.isArray(data?.holidays)) data.holidays.forEach((x) => add(holidays, x))
    if (Array.isArray(data?.workdays)) data.workdays.forEach((x) => add(workdays, x))
    const table = data?.holiday && typeof data.holiday === 'object' ? data.holiday : null
    if (table !== null) {
      for (const [key, value] of Object.entries(table)) {
        if (value && typeof value === 'object' && value.holiday === true) add(holidays, key)
        else if (value && typeof value === 'object' && value.holiday === false) add(workdays, key)
      }
    }
    if (Array.isArray(data?.days)) {
      for (const day of data.days) {
        if (!day || typeof day !== 'object') continue
        if (day.isOffDay === true) add(holidays, day.date)
        else if (day.isOffDay === false) add(workdays, day.date)
      }
    }
    return { holidays: [...holidays], workdays: [...workdays] }
  }

  /**
   * 依次尝试主地址与备选镜像：同一份 holiday-cn 数据在 GitHub Raw、jsDelivr、
   * Statically、ghproxy 上都有副本，某个 CDN 在用户网络里不可达时可以自动降级。
   */
  function calendarCandidates(url, year) {
    const primary = String(url).replaceAll('{year}', year)
    const list = [primary]
    const marker = /NateScarlet\/holiday-cn(?:@master|\/master)?\//
    if (marker.test(primary)) {
      const tail = primary.split(marker).pop()
      if (typeof tail === 'string' && tail !== '') {
        const mirrors = [
          `https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/${tail}`,
          `https://fastly.jsdelivr.net/gh/NateScarlet/holiday-cn@master/${tail}`,
          `https://cdn.statically.io/gh/NateScarlet/holiday-cn/master/${tail}`,
          `https://ghproxy.net/https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/${tail}`,
        ]
        for (const mirror of mirrors) if (!list.includes(mirror)) list.push(mirror)
      }
    }
    return list
  }

  let calendarRefreshing = null
  let lastCalendarAttempt = 0

  /** 自动抓取假期日历；失败只记 lastError，不影响手动配置。 */
  async function refreshCalendar(reason) {
    const calendar = normalizeSchedule(settings).calendar
    if (calendar.mode !== 'auto' || !calendar.url) return false
    if (calendarRefreshing !== null) return calendarRefreshing
    lastCalendarAttempt = Date.now()
    calendarRefreshing = (async () => {
      const year = dateKey(settings.timeZone).slice(0, 4)
      const candidates = calendarCandidates(calendar.url, year)
      let lastError = null
      for (const url of candidates) {
        try {
          const response = await fetch(url, { signal: AbortSignal.timeout(15000) })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const parsed = parseCalendarPayload(await response.json(), year)
          if (parsed.holidays.length === 0 && parsed.workdays.length === 0) throw new Error('返回数据里没有假期信息')
          settings.calendar = { ...normalizeSchedule(settings).calendar, ...parsed, updatedAt: Date.now(), lastError: null }
          saveSettings()
          traceEvent({ phase: 'calendar', ok: true, reason, holidays: parsed.holidays.length, workdays: parsed.workdays.length, url })
          return true
        } catch (error) {
          lastError = error
        }
      }
      settings.calendar = { ...normalizeSchedule(settings).calendar, lastError: describeError(lastError) }
      saveSettings()
      traceEvent({ phase: 'calendar', ok: false, reason, error: describeError(lastError), url: candidates[0] })
      return false
    })()
    return calendarRefreshing
  }

  let pumping = false
  async function pump() {    if (pumping || disposed) return
    pumping = true
    try {
      const calendar = normalizeSchedule(settings).calendar
      if (calendar.mode === 'auto' && Date.now() - lastCalendarAttempt > CALENDAR_REFRESH_MS) {
        void refreshCalendar('stale')
      }
      const limit = Math.max(1, Number(settings.maxConcurrent) || 1)
      const inflight = []
      while (!disposed && scheduleNow().isValley) {
        if (activeSessions.size >= limit) break
        const next = items.find((item) => normalizeStatus(item) === 'queued' && !activeSessions.has(item.sessionId))
        if (next === undefined) break
        // dispatchItem 会在第一个 await 之前就占住会话，所以这里可以并发起多条；
        // 同一会话仍由 activeSessions 保证串行，maxConcurrent 才是真正的并发上限。
        inflight.push(dispatchItem(next).catch(() => {}))
      }
      if (inflight.length > 0) await Promise.all(inflight)
    } finally {
      pumping = false
    }
  }

  /**
   * 关闭调度时的一次性冲刷：不看谷时窗口，把仍在排队的条目按顺序发出去。
   * 用户点「关闭调度」的意图就是「现在就发」，而不是「以后也别排了」。
   */
  let flushing = false
  async function flushQueued() {
    if (flushing || disposed) return
    flushing = true
    try {
      while (!disposed) {
        const next = items.find((item) => normalizeStatus(item) === 'queued' && !activeSessions.has(item.sessionId))
        if (next === undefined) break
        await dispatchItem(next)
      }
    } finally {
      flushing = false
    }
  }

  function stateForClient() {
    return snapshot()
  }

  async function readBody(req) {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > 1_000_000) throw new Error('请求体过大')
      chunks.push(chunk)
    }
    if (chunks.length === 0) return {}
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (parsed === null || typeof parsed !== 'object') throw new Error('请求体必须是 JSON 对象')
    return parsed
  }

  function sendJson(res, payload, status = 200) {
    if (res.writableEnded) return
    const body = JSON.stringify(payload)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(body)
  }

  /** Only this GUI origin (loopback aliases included) may call the route. */
  function originAllowed(req) {
    const origin = req.headers.origin
    if (typeof origin !== 'string' || origin === '') return true
    try {
      const expected = ctx.webServer.getOrigin()
      if (origin === expected) return true
      const host = new URL(origin).hostname
      return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
    } catch {
      return false
    }
  }

  async function handle(req, res) {
    if (!originAllowed(req)) {
      sendJson(res, { ok: false, error: 'forbidden origin' }, 403)
      return
    }
    const method = (req.method ?? 'GET').toUpperCase()
    let op = 'state'
    let payload = {}
    try {
      if (method === 'POST') {
        payload = await readBody(req)
        op = typeof payload.op === 'string' ? payload.op : 'state'
      } else if (method !== 'GET') {
        sendJson(res, { ok: false, error: `unsupported method ${method}` }, 405)
        return
      }
      switch (op) {
        case 'state':
          sendJson(res, stateForClient())
          return
        case 'enqueue': {
          const item = enqueue(payload)
          sendJson(res, { ok: true, item: publicItem(item), state: stateForClient() })
          void pump()
          return
        }
        case 'remove': {
          const removed = removeItem(payload.id)
          if (removed === null) {
            // 重复点击或状态过期：按「已经没了」处理，界面不应报错。
            traceEvent({ op: 'remove', id: String(payload.id), found: false })
            sendJson(res, { ok: true, removed: null, state: stateForClient() })
            return
          }
          traceEvent({ op: 'remove', id: removed.id, status: removed.status, cancelled: removed.cancelled === true })
          sendJson(res, { ok: true, removed: removed.id, state: stateForClient() })
          return
        }
        case 'dispatchNow': {
          const item = items.find((row) => row.id === payload.id)
          if (item === undefined) throw new Error('队列里没有这条记录')
          if (item.status === 'dispatching') throw new Error('这条正在派发中')
          item.status = 'queued'
          item.cancelled = false
          save()
          traceEvent({ op: 'dispatchNow', id: item.id })
          // 用户点的「立即发送」是显式动作：不等谷时窗口，直接派发。
          void dispatchItem(item)
          sendJson(res, { ok: true, state: stateForClient() })
          return
        }
        case 'setArmed': {
          setArmed(payload.armed)
          traceEvent({ op: 'setArmed', armed: settings.armed === true })
          // 关闭调度 = 现在就要发出去：排队中的条目立刻派发，不再等谷时。
          if (settings.armed === false) void flushQueued()
          sendJson(res, stateForClient())
          return
        }
        case 'trace': {
          // Temporary diagnostic channel: the Client half reports why a submission
          // was or was not intercepted, so the panel and the composer agree.
          traceEvent(payload)
          sendJson(res, { ok: true })
          return
        }
        case 'calendarRefresh': {
          const ok = await refreshCalendar('manual')
          sendJson(res, { ok, state: stateForClient() })
          return
        }
        case 'config':
          applyConfig(payload)
          sendJson(res, stateForClient())
          return
        case 'clearFinished': {
          for (let i = items.length - 1; i >= 0; i -= 1) {
            if (!isActive(items[i])) items.splice(i, 1)
          }
          save()
          sendJson(res, stateForClient())
          return
        }
        default:
          sendJson(res, { ok: false, error: `unknown op ${op}` }, 400)
      }
    } catch (error) {
      const message = typeof error?.message === 'string' ? error.message : String(error)
      traceEvent({ op: 'op-error', requestOp: op, message })
      sendJson(res, { ok: false, error: message }, 400)
    }
  }

  restoreSettings()
  rotateTraceLog()

  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: ROUTE, handler: handle }))

  const pollMs = Math.max(5, Number(settings.pollSeconds) || DEFAULTS.pollSeconds) * 1000
  ctx.effect(() => ctx.setInterval(() => {
    if (disposed) return
    void pump()
  }, pollMs))

  ctx.effect(() => {
    disposed = false
    void pump()
    return () => { disposed = true }
  })

  // 启动即尝试拉一次假期日历（自动模式下）；失败也不阻塞任何功能。
  void refreshCalendar('boot')
}
