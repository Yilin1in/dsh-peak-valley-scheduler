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

import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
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
export const inject = ['webServer', 'sessionController', 'std:timer']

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
  // 唯一后缀：并发写同一文件时各自的临时文件互不踩踏，失败也会被清掉。
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8')
    renameSync(tmp, file)
  } catch (error) {
    try { rmSync(tmp, { force: true }) } catch { /* 清理失败也不影响原始错误 */ }
    throw error
  }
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
 *
 * 文件可能被外部进程写坏（null、非对象、缺字段、超长文本），逐条校验并规范化，
 * 避免一条坏数据让整个插件启动失败或把畸形载荷写进请求。
 */
function loadQueue() {
  const stored = readJsonFile(queuePath(), undefined)
  const raw = Array.isArray(stored?.items) ? stored.items : []
  const out = []
  for (const candidate of raw) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue
    if (typeof candidate.id !== 'string' || candidate.id === '') continue
    if (typeof candidate.sessionId !== 'string' || candidate.sessionId === '') continue
    const text = asText(candidate.text)
    if (text.trim() === '') continue
    const status = normalizeStatus(candidate.status === 'dispatching' ? { status: 'queued' } : candidate)
    out.push({
      id: candidate.id.slice(0, 128),
      sessionId: candidate.sessionId.slice(0, 256),
      sessionTitle: typeof candidate.sessionTitle === 'string' && candidate.sessionTitle.trim() !== ''
        ? asText(candidate.sessionTitle, 120)
        : null,
      text,
      preview: previewOf(text),
      createdAt: Number.isFinite(candidate.createdAt) ? candidate.createdAt : Date.now(),
      status,
      dispatchedAt: Number.isFinite(candidate.dispatchedAt) ? candidate.dispatchedAt : null,
      finishedAt: Number.isFinite(candidate.finishedAt) ? candidate.finishedAt : null,
      error: typeof candidate.error === 'string' ? asText(candidate.error, 500) : null,
      attempts: Number.isInteger(candidate.attempts) && candidate.attempts >= 0 ? candidate.attempts : 0,
      cancelled: candidate.cancelled === true,
    })
  }
  return out.length > MAX_ITEMS ? out.slice(-MAX_ITEMS) : out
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
  /** 正在派发中的条目对象；用于拒绝「立即发送」对同一条的并发重入。 */
  const inflightItems = new Set()
  let disposed = false

  const save = () => {
    // Trim in memory as well, so a long-running Host does not accumulate history
    // beyond the 300 rows the file is allowed to keep. 先删已完结的最旧记录，
    // 绝不能在超限时把还在排队（queued）的提示词静默丢掉。
    while (items.length > MAX_ITEMS) {
      const finishedIndex = items.findIndex((row) => !isActive(row))
      if (finishedIndex < 0) break
      items.splice(finishedIndex, 1)
    }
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
    // 活跃条目达到上限时必须报错：否则 save() 会为了腾位置删掉排队中的提示词，
    // 而客户端已经清空了输入框，等于静默丢消息。
    if (items.filter((row) => isActive(row)).length >= MAX_ITEMS) {
      throw new Error(`等待清单已满（最多 ${MAX_ITEMS} 条待发送），请稍后再试`)
    }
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
        const candidateUrl = calendar.url.trim()
        let parsedUrl = null
        try {
          parsedUrl = new URL(candidateUrl.replaceAll('{year}', '2026'))
        } catch {
          throw new Error('日历接口地址格式无效')
        }
        // 只允许 http(s)：file:/data: 之类会变成读取本机文件的通道，必须挡在门口。
        if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
          throw new Error('日历接口仅支持 HTTP/HTTPS 地址')
        }
        next.url = candidateUrl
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
    } catch (error) {
      // A read-only home must not break the panel; the in-memory value still applies.
      traceEvent({ op: 'settings-save-error', message: describeError(error) })
    }
  }

  function restoreSettings() {
    const stored = readJsonFile(join(dataDir(), 'settings.json'), undefined)
    // 手工改坏的文件可能是 null / 数组，二者都不能当成设置对象读。
    if (stored === null || stored === undefined || typeof stored !== 'object' || Array.isArray(stored)) return
    if (typeof stored.timeZone === 'string' && stored.timeZone.trim() !== '') {
      const timeZone = stored.timeZone.trim()
      try {
        // 非法时区会让之后每次 Intl.DateTimeFormat 调用都抛 RangeError，先在这里筛掉。
        new Intl.DateTimeFormat('en-GB', { timeZone }).format(new Date())
        settings.timeZone = timeZone
      } catch {
        // 保留默认时区
      }
    }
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
    inflightItems.add(item)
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
      inflightItems.delete(item)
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
      if (statSync(tracePath()).size <= 4 * 1024 * 1024) return
      // Windows 上 rename 到已存在的文件会失败，先删旧文件再轮转。
      try { rmSync(`${tracePath()}.1`, { force: true }) } catch { /* ignore */ }
      renameSync(tracePath(), `${tracePath()}.1`)
    } catch {
      // No log yet (or no permission) — nothing to rotate.
    }
  }

  let traceWrites = 0
  const MAX_TRACE_ENTRY_BYTES = 2048

  function traceEvent(entry) {
    try {
      let text = JSON.stringify(entry)
      if (typeof text !== 'string' || text === '') text = String(entry)
      // 外部可通过 op:'trace' 写日志；单条超过 2KB 就截断，防止日志被灌爆。
      if (Buffer.byteLength(text, 'utf8') > MAX_TRACE_ENTRY_BYTES) {
        text = `${text.slice(0, MAX_TRACE_ENTRY_BYTES)}…(truncated)`
      }
      appendFileSync(tracePath(), `${new Date().toISOString()} ${text}\n`, 'utf8')
      traceWrites += 1
      if (traceWrites % 128 === 0) rotateTraceLog()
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
  const CALENDAR_MAX_BYTES = 512 * 1024

  /** 自动抓取假期日历；失败只记 lastError，不影响手动配置。 */
  async function refreshCalendar(reason) {
    const calendar = normalizeSchedule(settings).calendar
    if (calendar.mode !== 'auto' || !calendar.url) return false
    if (calendarRefreshing !== null) return calendarRefreshing
    lastCalendarAttempt = Date.now()
    calendarRefreshing = (async () => {
      try {
        const year = dateKey(settings.timeZone).slice(0, 4)
        const candidates = calendarCandidates(calendar.url, year)
        let lastError = null
        for (const url of candidates) {
          try {
            const response = await fetch(url, { signal: AbortSignal.timeout(15000) })
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            const declared = Number(response.headers.get('content-length'))
            if (Number.isFinite(declared) && declared > CALENDAR_MAX_BYTES) throw new Error('日历响应体过大')
            const rawText = await response.text()
            // 远程数据源不可信：超过 512KB 直接放弃，避免一个大响应吃满内存。
            if (rawText.length > CALENDAR_MAX_BYTES) throw new Error('日历响应体过大')
            const parsed = parseCalendarPayload(JSON.parse(rawText), year)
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
      } finally {
        // 不复位的话，第一次抓取结束后手动刷新、改配置、6 小时周期刷新都会永远
        // 拿到这个已经结束的 Promise，日历再也不会更新。
        calendarRefreshing = null
      }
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
      // 用户中途重新打开调度就别再冲刷了：否则后面的消息会绕过节流继续直发。
      while (!disposed && settings.armed === false) {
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
      if (size > 1_000_000) {
        // 已经收下的流要主动断开，别让对端继续往一个没人要的请求里灌数据。
        try { req.destroy() } catch { /* ignore */ }
        throw new Error('请求体过大')
      }
      chunks.push(chunk)
    }
    if (chunks.length === 0) return {}
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('请求体必须是 JSON 对象')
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

  /** Only the local DSH GUI may call the route. */
  function originAllowed(req) {
    const isLoopbackHost = (host) => host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
    let expectedUrl = null
    try { expectedUrl = new URL(ctx.webServer.getOrigin()) } catch { /* keep null */ }

    // DNS Rebinding：evil.com 解析到 127.0.0.1 时 Origin 可能是空的，但 Host 会露馅。
    const hostHeader = req.headers.host
    if (typeof hostHeader === 'string' && hostHeader !== '') {
      let requestHost = null
      try { requestHost = new URL(`http://${hostHeader}`) } catch { return false }
      if (!isLoopbackHost(requestHost.hostname)) return false
      if (expectedUrl !== null && requestHost.port !== '' && requestHost.port !== expectedUrl.port) return false
    }

    // 浏览器若明确告知跨站，直接拒绝；缺失该头（老工具/脚本）不阻断。
    const fetchSite = req.headers['sec-fetch-site']
    if (typeof fetchSite === 'string' && fetchSite !== 'same-origin' && fetchSite !== 'none') return false

    const origin = req.headers.origin
    if (typeof origin !== 'string' || origin === '') return true
    try {
      const expected = ctx.webServer.getOrigin()
      if (origin === expected) return true
      const parsed = new URL(origin)
      if (!isLoopbackHost(parsed.hostname)) return false
      // 同机其他端口（如 localhost:3000 的本地预览页）也必须挡住，不能只看 hostname。
      if (expectedUrl !== null && (parsed.protocol !== expectedUrl.protocol || parsed.port !== expectedUrl.port)) return false
      return true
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
        // no-cors 简单请求只能发 text/plain；强制 JSON 才能把这类跨站写请求挡在门外。
        const contentType = String(req.headers['content-type'] ?? '').toLowerCase()
        if (!contentType.startsWith('application/json')) {
          sendJson(res, { ok: false, error: 'content-type must be application/json' }, 415)
          return
        }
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
          if (item.status === 'dispatching' || inflightItems.has(item)) throw new Error('这条正在派发中')
          // 同一会话必须保持串行：别的条目还在派发时，这条先排队等下一次。
          if (activeSessions.has(item.sessionId)) throw new Error('该会话当前已有消息正在派发，请稍候')
          item.status = 'queued'
          item.cancelled = false
          save()
          traceEvent({ op: 'dispatchNow', id: item.id })
          // 用户点的「立即发送」是显式动作：不等谷时窗口，直接派发。
          void dispatchItem(item).catch(() => {})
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
      // fs 等系统异常自带 code 和本机绝对路径，对外只给脱敏提示；业务校验错误照常返回。
      const internal = typeof error?.code === 'string'
      sendJson(res, { ok: false, error: internal ? '服务器内部错误，请查看宿主日志' : message }, internal ? 500 : 400)
    }
  }

  restoreSettings()
  rotateTraceLog()

  ctx.effect(() => {
    try {
      return ctx.webServer.register({ kind: 'exact', path: ROUTE, handler: handle })
    } catch (error) {
      // 热重载时旧 Fiber 可能还没释放路由；这里吞掉重复注册异常，
      // 否则 effect 同步抛错会让整个插件 Fiber 失败，连定时派发都起不来。
      traceEvent({ op: 'route-register-error', message: describeError(error) })
      return () => {}
    }
  })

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
