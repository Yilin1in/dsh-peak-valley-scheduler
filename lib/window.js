// 峰谷窗口的纯计算逻辑（无 I/O、无 cordis 依赖）。
// 宿主侧（index.js）与测试共用；客户端通过宿主状态拿结果，不直接 import 本文件。
//
// 调度模型：工作日与节假日各有一组谷时窗口，每组可以有多段（例如凌晨 + 中午）。
// 「今天算工作日还是节假日」由假期日历决定：优先用日历里的放假日/调休上班日，
// 都没有时按周末判定。日历数据可以自动抓取，也可以手动维护。

/** 默认：工作日 12:01–13:50 与 18:01–翌日 08:50；节假日全天 00:00–23:59。 */
export const DEFAULT_SCHEDULE = Object.freeze({
  timeZone: 'Asia/Shanghai',
  windows: Object.freeze({
    working: Object.freeze([Object.freeze({ start: '12:01', end: '13:50' }), Object.freeze({ start: '18:01', end: '08:50' })]),
    holiday: Object.freeze([Object.freeze({ start: '00:00', end: '23:59' })]),
  }),
  calendar: Object.freeze({
    mode: 'auto',
    url: 'https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master/{year}.json',
    holidays: Object.freeze([]),
    workdays: Object.freeze([]),
    updatedAt: null,
  }),
})

/** 'HH:mm' → 当日分钟数；非法输入返回 null。 */
export function parseHM(text) {
  if (typeof text !== 'string') return null
  const m = /^(\d{1,2}):(\d{2})$/.exec(text.trim())
  if (!m) return null
  const h = Number(m[1])
  const min = Number(m[2])
  if (!(h >= 0 && h <= 23 && min >= 0 && min <= 59)) return null
  return h * 60 + min
}

/** 'HH:mm' 的规范化展示（补零）；非法返回 null。 */
export function formatHM(text) {
  const minutes = parseHM(text)
  if (minutes === null) return null
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
}

/** 某个时间点在该时区的「时/分」。用 Intl 而不是本地 Date，保证跨时区正确。 */
export function timeParts(timeZone, at = Date.now()) {
  const dtf = new Intl.DateTimeFormat('en-GB', {
    timeZone: timeZone || DEFAULT_SCHEDULE.timeZone,
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit',
  })
  const parts = dtf.formatToParts(new Date(at))
  let hour = 0
  let minute = 0
  for (const p of parts) {
    if (p.type === 'hour') hour = Number(p.value)
    if (p.type === 'minute') minute = Number(p.value)
  }
  return { hour, minute, minutes: hour * 60 + minute }
}

/** 该时区的日期键 YYYY-MM-DD。 */
export function dateKey(timeZone, at = Date.now()) {
  const dtf = new Intl.DateTimeFormat('en-CA', {
    timeZone: timeZone || DEFAULT_SCHEDULE.timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
  return dtf.format(new Date(at))
}

/** YYYY-MM-DD 的星期（0=周日 … 6=周六）。 */
export function weekdayOf(dateKeyText) {
  const [y, m, d] = String(dateKeyText).split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay()
}

/** YYYY-MM-DD 加减天数（纯日历运算，不看时区）。 */
export function shiftDate(dateKeyText, days) {
  const [y, m, d] = String(dateKeyText).split('-').map(Number)
  const t = new Date(Date.UTC(y, m - 1, d + days))
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(t.getUTCDate()).padStart(2, '0')}`
}

function toMinutes(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < 1440) return value
  return parseHM(value)
}

/** 接受 "HH:mm-HH:mm" / {start,end} / [start,end]，规范化成 [{start,end}] 并去重。 */
export function normalizeWindows(list) {
  if (!Array.isArray(list)) return []
  const out = []
  const seen = new Set()
  for (const entry of list) {
    let start = null
    let end = null
    if (typeof entry === 'string') {
      const m = /^\s*(\d{1,2}:\d{2})\s*[-–~]\s*(\d{1,2}:\d{2})\s*$/.exec(entry)
      if (m) {
        start = formatHM(m[1])
        end = formatHM(m[2])
      }
    } else if (Array.isArray(entry)) {
      start = formatHM(entry[0])
      end = formatHM(entry[1])
    } else if (entry && typeof entry === 'object') {
      start = formatHM(entry.start)
      end = formatHM(entry.end)
    }
    if (start === null || end === null || start === end) continue
    const key = `${start}-${end}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ start, end })
  }
  return out
}

function normalizeCalendar(raw) {
  const calendar = raw && typeof raw === 'object' ? raw : {}
  const mode = calendar.mode === 'manual' ? 'manual' : 'auto'
  const url = typeof calendar.url === 'string' && calendar.url.trim() !== '' ? calendar.url.trim() : DEFAULT_SCHEDULE.calendar.url
  const clean = (value) => Array.isArray(value)
    ? value.filter((x) => typeof x === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x))
    : []
  return {
    mode,
    url,
    holidays: clean(calendar.holidays),
    workdays: clean(calendar.workdays),
    updatedAt: Number.isFinite(calendar.updatedAt) ? calendar.updatedAt : null,
    lastError: typeof calendar.lastError === 'string' ? calendar.lastError : null,
  }
}

/** 任意来源的配置 → 完整的 schedule（兼容旧的 valleyStart/valleyEnd 单窗口配置）。 */
export function normalizeSchedule(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  let timeZone = typeof source.timeZone === 'string' && source.timeZone.trim() !== ''
    ? source.timeZone.trim()
    : DEFAULT_SCHEDULE.timeZone
  // 非法时区会让之后每次 Intl.DateTimeFormat 调用都抛 RangeError，这里统一退回默认时区。
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone }).format(new Date())
  } catch {
    timeZone = DEFAULT_SCHEDULE.timeZone
  }
  const legacy = normalizeWindows([{ start: source.valleyStart, end: source.valleyEnd }])
  const windowsRaw = source.windows && typeof source.windows === 'object' ? source.windows : {}
  let working = normalizeWindows(windowsRaw.working)
  let holiday = normalizeWindows(windowsRaw.holiday)
  // 两类都为空（例如旧版配置或新安装）才回退默认；只清空其中一类是合法用法：
  // 表示该类日期不设谷时（当天不派发）。
  if (working.length === 0 && holiday.length === 0) {
    if (legacy.length > 0) {
      working = legacy
      holiday = legacy
    } else {
      working = [...DEFAULT_SCHEDULE.windows.working]
      holiday = [...DEFAULT_SCHEDULE.windows.holiday]
    }
  }
  return {
    timeZone,
    windows: { working, holiday },
    calendar: normalizeCalendar(source.calendar),
  }
}

/** 某一天是工作日还是节假日。 */
export function dayTypeOf(dateKeyText, weekday, calendar) {
  const holidays = new Set(calendar?.holidays ?? [])
  const workdays = new Set(calendar?.workdays ?? [])
  if (holidays.has(dateKeyText)) return 'holiday'
  if (workdays.has(dateKeyText)) return 'working'
  return weekday === 0 || weekday === 6 ? 'holiday' : 'working'
}

/** 某一天的谷时窗口（规范化成含分钟数的对象，并按开始时间升序）。 */
export function rangesFor(schedule, dateKeyText, weekday) {
  const type = dayTypeOf(dateKeyText, weekday, schedule.calendar)
  return schedule.windows[type]
    .map((range) => ({
      start: range.start,
      end: range.end,
      startMin: parseHM(range.start),
      endMin: parseHM(range.end),
    }))
    // 用户添加窗口的顺序未必是按时间排的（先加晚间段再加午间段很常见），
    // nextStart 依赖升序遍历，否则会跳过当天更早的谷时窗口。
    .sort((a, b) => a.startMin - b.startMin)
}

function labelForDay(today, dayIndex, startText) {
  if (dayIndex === 0) return `今天 ${startText}`
  if (dayIndex === 1) return `明天 ${startText}`
  return `${shiftDate(today, dayIndex).slice(5)} ${startText}`
}

/**
 * 当前时刻的调度状态：是否在谷时、所在窗口、距离结束/开始还有多久。
 * 支持多段窗口与跨零点窗口；下一个谷时最多向后找 8 天。
 */
export function scheduleState(schedule, at = Date.now()) {
  const s = normalizeSchedule(schedule)
  const timeZone = s.timeZone
  const now = timeParts(timeZone, at)
  const nowMin = now.minutes
  const today = dateKey(timeZone, at)
  const weekday = weekdayOf(today)
  const todayWindows = rangesFor(s, today, weekday)
  const dayType = dayTypeOf(today, weekday, s.calendar)
  const yesterday = shiftDate(today, -1)
  const yesterdayWindows = rangesFor(s, yesterday, weekdayOf(yesterday))

  let active = null
  for (const range of todayWindows) {
    if (range.startMin < range.endMin) {
      if (nowMin >= range.startMin && nowMin < range.endMin) { active = { range, dayIndex: 0 }; break }
    } else if (nowMin >= range.startMin) { // 跨零点：今天 [start, 24:00)
      active = { range, dayIndex: 0 }
      break
    }
  }
  if (active === null) {
    for (const range of yesterdayWindows) {
      if (range.startMin > range.endMin && nowMin < range.endMin) { // 昨天跨零点窗口在今天凌晨的尾巴
        active = { range, dayIndex: -1 }
        break
      }
    }
  }

  let msToEnd = 0
  let activeRange = null
  if (active !== null) {
    activeRange = { start: active.range.start, end: active.range.end }
    msToEnd = active.dayIndex === 0
      ? (active.range.startMin < active.range.endMin
        ? (active.range.endMin - nowMin) * 60000
        : (1440 - nowMin + active.range.endMin) * 60000)
      : (active.range.endMin - nowMin) * 60000
  }

  let nextStart = null
  if (active === null) {
    for (let dayIndex = 0; dayIndex <= 8 && nextStart === null; dayIndex += 1) {
      const date = shiftDate(today, dayIndex)
      const ranges = rangesFor(s, date, weekdayOf(date))
      for (const range of ranges) {
        if (dayIndex === 0 && range.startMin <= nowMin) continue
        const offset = (dayIndex * 1440 + range.startMin - nowMin) * 60000
        if (offset <= 0) continue
        nextStart = { dayIndex, ms: offset, at: labelForDay(today, dayIndex, range.start), start: range.start, end: range.end }
        break
      }
    }
  }

  return {
    valid: true,
    timeZone,
    dayType,
    date: today,
    weekday,
    isValley: active !== null,
    activeRange,
    msToEnd,
    msToStart: nextStart?.ms ?? 0,
    nextStart,
    todayWindows: todayWindows.map((range) => ({ start: range.start, end: range.end, label: `${range.start}–${range.end}` })),
    nowMinutes: nowMin,
    now: { hour: now.hour, minute: now.minute },
  }
}

/** 人类可读的剩余时长：'1 小时 12 分' / '46 分' / '--'。 */
export function humanDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '--'
  const total = Math.floor(ms / 60000)
  const h = Math.floor(total / 60)
  const m = total % 60
  if (h > 0 && m > 0) return `${h} 小时 ${m} 分`
  if (h > 0) return `${h} 小时`
  return `${m} 分`
}

/** 队列条目状态 → 是否还在等待派发。 */
export const ACTIVE_STATUSES = Object.freeze(['queued', 'dispatching'])

export function isActive(item) {
  return item?.status === 'queued' || item?.status === 'dispatching'
}
