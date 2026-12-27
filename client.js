// 峰谷调度 — Client half (runs inside the DSH Web page).
//
// Three jobs:
//   1. Intercept a composer submission while the Host reports peak hours and
//      the feature is armed: hand the text to the Host queue instead of sending.
//   2. Render a status strip under the composer (`conversation.composer.dock`).
//   3. Render the waiting-list drawer as a fixed right panel (`shell.overlay`).
//
// Interception is the one place that touches a shipped service: the composer's
// real submission point is `conversation.sendSession`, so the shared prototype
// is wrapped once and restored on unload. Returning `{ kind: 'success' }` makes
// the composer clear itself exactly as a normal admit does.

window.__ModuleLoader__.load({
  id: 'dsh-peak-valley-scheduler',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Every button pins its type so it can never submit a surrounding form. */
    const button = (props, ...children) => h('button', { type: 'button', ...props }, ...children)

    const NS = 'peak-valley'
    const API_PATH = '/peak-valley-scheduler/api'
    const STALE_MS = 15000
    const TITLES = new Map()

    /**
     * Tiny JSON transport to the Host route registered by index.js.
     * 只有幂等操作才自动重试：`enqueue`/`remove`/`dispatchNow` 重试可能造成
     * 重复入队或双发，网络抖动时应把结果交回调用方（enqueue 会回退到普通发送）。
     */
    const RETRY_SAFE_OPS = new Set(['state', 'setArmed', 'trace', 'clearFinished', 'calendarRefresh', 'config'])

    async function callApi(op, payload = {}, options = {}) {
      const retry = options.retry ?? RETRY_SAFE_OPS.has(op)
      const attempts = retry ? 2 : 1
      let lastError = null
      // 宿主刚重载时连接可能短暂不可用：网络层失败自动重试一次，HTTP 业务错误不重试。
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        let res = null
        try {
          res = await fetch(API_PATH, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ op, ...payload }),
          })
        } catch (error) {
          lastError = error
          if (attempt < attempts - 1) {
            await new Promise((resolve) => setTimeout(resolve, 400))
            continue
          }
          break
        }
        if (!res.ok) throw new Error(`峰谷调度接口返回 ${res.status}`)
        const data = await res.json()
        if (data && data.ok === false) throw new Error(data.error || '请求失败')
        return data
      }
      throw new Error(`宿主未响应（${lastError?.message ?? '网络错误'}），稍后再试`)
    }

    /** Cross-session status cache shared by the dock, the drawer and the interceptor. */
    function createStore() {
      let state = {
        ok: false,
        ready: false,
        error: null,
        armed: true,
        items: [],
        counts: { queued: 0, dispatching: 0, done: 0, failed: 0 },
        window: null,
        config: null,
      }
      let fetchedAt = 0
      const listeners = new Set()

      const emit = () => { for (const listener of listeners) listener() }

      const set = (patch) => {
        state = { ...state, ...patch, updatedAt: Date.now() }
        emit()
      }

      const subscribe = (listener) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      }

      const getSnapshot = () => state

      async function refresh() {
        try {
          const data = await callApi('state')
          fetchedAt = Date.now()
          set({ ...data, ok: true, ready: true, error: null })
        } catch (error) {
          set({ error: typeof error?.message === 'string' ? error.message : String(error), ready: true })
        }
        return state
      }

      async function ensureFresh(maxAge = STALE_MS) {
        if (state.ready && Date.now() - fetchedAt < maxAge) return state
        return refresh()
      }

      async function run(op, payload) {
        const startedAt = performance.now()
        try {
          const data = await callApi(op, payload)
          fetchedAt = Date.now()
          // 写操作的回包是 { ...附加字段, state: 最新快照 }；把它摊平后再合并，
          // 队列条目才能立刻出现在清单里，而不用等下一次轮询。
          const flat = data !== null && typeof data === 'object' && data.state !== null && typeof data.state === 'object'
            ? { ...data.state, ...data }
            : data
          set({ ...flat, ok: true, ready: true, error: null })
          trace('op', { name: op, ok: true, ms: Math.round(performance.now() - startedAt) })
          return data
        } catch (error) {
          trace('op', { name: op, ok: false, ms: Math.round(performance.now() - startedAt), message: String(error?.message ?? error) })
          throw error
        }
      }

      return { getSnapshot, subscribe, refresh, ensureFresh, run, patchLocal: set }
    }

    // One module instance normally owns both the interception and the UI, but a
    // hot reload or a duplicated bundle can leave an older evaluation installed
    // on the prototype. Pinning the store on `window` makes every evaluation see
    // the same snapshot, so a queued item never waits for a poll to show up.
    let rootContext

    const store = (() => {
      try {
        if (typeof window !== 'undefined' && window.__peakValleyStore__) return window.__peakValleyStore__
        const created = createStore()
        if (typeof window !== 'undefined') window.__peakValleyStore__ = created
        return created
      } catch {
        return createStore()
      }
    })()
    const INSTANCE = (() => {
      try { return Math.random().toString(36).slice(2, 6) } catch { return '?' }
    })()

    /** Fire-and-forget diagnostic beacon; the Host appends it to trace.log. */
    function trace(phase, payload = {}) {
      try {
        void fetch(API_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ op: 'trace', phase, inst: INSTANCE, ...payload }),
          keepalive: true,
        }).catch(() => {})
      } catch { /* diagnostics must never change behaviour */ }
    }

    function useStore(source) {
      return React.useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot)
    }

    function formatClock(ms) {
      if (typeof ms !== 'number' || ms <= 0) return ''
      const date = new Date(ms)
      const hh = String(date.getHours()).padStart(2, '0')
      const mm = String(date.getMinutes()).padStart(2, '0')
      return `${hh}:${mm}`
    }

    function shortId(id) {
      return typeof id === 'string' ? id.slice(0, 8) : '?'
    }

    const STATUS_TEXT = {
      queued: '等待中',
      dispatching: '发送中',
      done: '已发送',
      failed: '失败',
      cancelled: '已取消',
    }

    const sharedCss = `
      .pvq-row{display:flex;align-items:center;gap:8px;pointer-events:auto;align-self:center;min-height:18px}
      .pvq-dot{width:8px;height:8px;border-radius:50%;flex:0 0 auto;background:var(--dsw-alias-state-idle-primary,#9aa0a6)}
      .pvq-dot.peak{background:var(--dsw-alias-state-warn-primary,#d97706)}
      .pvq-dot.valley{background:var(--dsw-alias-state-success-primary,#16a34a)}
      .pvq-status{display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:100%;cursor:pointer;padding:1px 8px;margin-left:-8px;border-radius:8px;transition:background-color .12s}
      .pvq-status:hover{background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.06))}
      .pvq-status .pvq-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#5f6368)}
      .pvq-status:hover .pvq-text{color:var(--dsw-alias-label-primary,#1f2328)}
      .pvq-btn{all:unset;box-sizing:border-box;display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:12px;line-height:18px;padding:1px 8px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.12));color:var(--dsw-alias-label-secondary,#5f6368);background:transparent;white-space:nowrap}
      .pvq-btn:hover{background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.04));color:var(--dsw-alias-label-primary,#1f2328)}
      .pvq-tab{all:unset;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;font-size:12px;line-height:18px;padding:2px 10px;border-radius:999px;border:1px solid transparent;color:var(--dsw-alias-label-secondary,#5f6368);background:transparent;white-space:nowrap}
      .pvq-tab:hover{background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.05))}
      .pvq-tab.active{border-color:var(--dsw-alias-border-l1,rgba(0,0,0,.14));color:var(--dsw-alias-label-primary,#1f2328);font-weight:600;background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.06))}
      .pvq-close{font-size:15px;line-height:18px;width:22px;height:22px;padding:0;display:inline-flex;align-items:center;justify-content:center;border-radius:50%;border-color:transparent;background:transparent;color:var(--dsw-alias-label-secondary,#5f6368)}
      .pvq-close:hover{background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.08));border-color:var(--dsw-alias-border-l1,rgba(0,0,0,.14));color:var(--dsw-alias-label-primary,#1f2328)}
      .pvq-btn.primary{color:var(--dsw-alias-brand-primary,#2563eb);border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 40%,transparent)}
      .pvq-btn.danger:hover{color:var(--dsw-alias-state-error-primary,#dc2626)}
      .pvq-btn[disabled]{opacity:.45;cursor:default}
      .pvq-chip{font-size:11px;line-height:16px;padding:0 6px;border-radius:999px;background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.05));color:var(--dsw-alias-label-secondary,#5f6368)}
      .pvq-badge{font-size:11px;line-height:16px;padding:0 6px;border-radius:999px;font-weight:500}
      .pvq-badge.queued{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d97706) 16%,transparent);color:var(--dsw-alias-state-warn-primary,#b45309)}
      .pvq-badge.dispatching{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 16%,transparent);color:var(--dsw-alias-brand-primary,#2563eb)}
      .pvq-badge.done{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 16%,transparent);color:var(--dsw-alias-state-success-primary,#15803d)}
      .pvq-badge.failed{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 16%,transparent);color:var(--dsw-alias-state-error-primary,#dc2626)}
      .pvq-badge.cancelled{background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.05));color:var(--dsw-alias-label-secondary,#9aa0a6)}
      .pvq-scrim{position:fixed;inset:0;z-index:2147482000;background:transparent}
      /* 三行截断后的「···」胶囊：浅底圆角、行内跟随文字末位，不会压住半截字。 */
      .pvq-more{all:unset;box-sizing:border-box;display:inline-block;vertical-align:baseline;margin-left:3px;cursor:pointer;font-size:11px;line-height:16px;padding:0 7px;border-radius:999px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.14));color:var(--dsw-alias-brand-primary,#2563eb)}
      .pvq-more:hover{background:var(--dsw-alias-bg-layer-3,rgba(127,127,127,.22))}
      .pvq-panel{position:fixed;top:var(--dsh-windows-titlebar-height,0px);right:0;bottom:0;width:400px;max-width:92vw;z-index:2147482001;display:flex;flex-direction:column;pointer-events:auto;background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#1f2328);border-left:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.1));box-shadow:-8px 0 24px rgba(0,0,0,.06);contain:strict;transform:translateZ(0);will-change:transform;overscroll-behavior:contain}
    `

    function SharedStyle() {
      return h('style', { 'data-peak-valley': 'shared' }, sharedCss)
    }

    // ---------------------------------------------------------------- dock ---

    function PeakDock(props) {
      const { store: source, useSessions } = props
      const state = useStore(source)
      const sessionId = props.sessionId
      if (typeof sessionId === 'string' && sessionId !== '') activeSessionId = sessionId
      const [busy, setBusy] = React.useState(false)

      // Keep a session-title registry for prompts enqueued from this session.
      let title = null
      try {
        title = useSessions ? useSessions((list) => list?.byId?.[sessionId]?.displayTitle) : null
      } catch {
        title = null
      }
      React.useEffect(() => {
        if (typeof title === 'string' && title !== '') TITLES.set(sessionId, title)
      }, [sessionId, title])

      const window = state.window
      const valley = window?.isValley === true
      const armed = state.armed !== false

      let statusText
      if (!state.ready) statusText = '连接中'
      else if (state.error) statusText = '宿主未响应，发送不受影响'
      else if (!armed) statusText = '调度已关闭'
      else if (valley) statusText = `目前谷时 · 下段峰时（剩余 ${window.msToEndLabel ?? '--'}）`
      else statusText = `目前峰时 · 下段谷时（${window.msToStartLabel ?? '--'}后）· 到点后自动发送`

      const toggle = async () => {
        if (busy) return
        setBusy(true)
        const next = !armed
        // 先乐观切换，点击立刻有反馈；失败再回读真实状态。
        source.patchLocal({ armed: next })
        try { await source.run('setArmed', { armed: next }) } catch { void source.refresh() }
        setBusy(false)
      }

      return h('div', { className: 'pvq-row' },
        h(SharedStyle),
        h('span', {
          className: 'pvq-status',
          style: { flex: '1 1 auto' },
          title: '打开等待清单',
          onClick: () => { openDrawer() },
        },
          h('span', { className: 'pvq-dot ' + (armed ? (valley ? 'valley' : 'peak') : ''), title: statusText }),
          h('span', { className: 'pvq-text' }, statusText),
        ),
        button({
          className: 'pvq-btn',
          disabled: busy,
          onClick: toggle,
          title: armed ? '关闭调度：峰时发送直接送出' : '开启调度：峰时发送先暂存',
        }, armed ? '关闭调度' : '开启调度'),
      )
    }

    // -------------------------------------------------------------- drawer ---

    const INPUT_STYLE = {
      fontSize: 12,
      padding: '2px 6px',
      borderRadius: 6,
      border: '1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.16))',
      background: 'var(--dsw-alias-bg-layer-1,#fff)',
      color: 'var(--dsw-alias-label-primary,#1f2328)',
      minWidth: 0,
    }
    const LABEL_STYLE = { fontSize: 11.5, color: 'var(--dsw-alias-label-secondary,#5f6368)' }
    const splitList = (text) => String(text ?? '').split(/[\s,，；]+/).filter((x) => x !== '')

    function typeLabelOf(dayType) {
      return dayType === 'holiday' ? '节假日' : '工作日'
    }

    const pad2 = (n) => String(n).padStart(2, '0')
    const parseHM = (text) => {
      const match = /^(\d{1,2}):(\d{2})$/.exec(String(text ?? '').trim())
      if (match === null) return null
      const hour = Number(match[1])
      const minute = Number(match[2])
      if (hour > 23 || minute > 59) return null
      return hour * 60 + minute
    }
    const fmtHM = (minutes) => `${pad2(Math.floor(minutes / 60) % 24)}:${pad2(minutes % 60)}`

    const labelOfRanges = (ranges) => (ranges ?? []).map((range) => `${range.start}–${range.end}`).join('、') || '无谷时'

    /**
     * 自定义时间输入：小时、分钟两个独立输入框，各自可用滚轮 / ↑↓ 调整。
     * 滚轮每 100 位移算一格，40ms 合帧，避免原生 time 控件在 Electron 里抽搐。
     */
    function TimeField({ value, onChange, label }) {
      const minutesOf = (raw) => {
        const minutes = parseHM(raw)
        return minutes === null ? 0 : minutes
      }
      const initial = minutesOf(value)
      const [hour, setHour] = React.useState(pad2(Math.floor(initial / 60)))
      const [minute, setMinute] = React.useState(pad2(initial % 60))
      const latest = React.useRef({ hour, minute, onChange })
      latest.current = { hour, minute, onChange }

      React.useEffect(() => {
        const minutes = minutesOf(value)
        setHour(pad2(Math.floor(minutes / 60)))
        setMinute(pad2(minutes % 60))
      }, [value])

      const apply = (field, step) => {
        const state = latest.current
        const hours = Number(state.hour)
        const mins = Number(state.minute)
        if (!Number.isFinite(hours) || !Number.isFinite(mins)) return
        let total = hours * 60 + mins + (field === 'hour' ? step * 60 : step)
        total = ((total % 1440) + 1440) % 1440
        const nextHour = pad2(Math.floor(total / 60))
        const nextMinute = pad2(total % 60)
        setHour(nextHour)
        setMinute(nextMinute)
        state.onChange(`${nextHour}:${nextMinute}`)
      }

      const normalize = () => {
        const state = latest.current
        const hours = Number(state.hour)
        const mins = Number(state.minute)
        if (!Number.isFinite(hours) || !Number.isFinite(mins)) return
        const nextHour = pad2(((Math.trunc(hours) % 24) + 24) % 24)
        const nextMinute = pad2(((Math.trunc(mins) % 60) + 60) % 60)
        setHour(nextHour)
        setMinute(nextMinute)
        if (`${nextHour}:${nextMinute}` !== value) state.onChange(`${nextHour}:${nextMinute}`)
      }

      const bindWheel = (el, field) => {
        if (el === null) return () => {}
        let acc = 0
        let at = 0
        const onWheel = (event) => {
          event.preventDefault()
          acc += event.deltaY
          const now = Date.now()
          // 同一帧只落一步，剩余位移留到下一帧，滚轮才连续不抽搐。
          if (now - at < 40) return
          let step = 0
          while (acc <= -100) { acc += 100; step += 1 }
          while (acc >= 100) { acc -= 100; step -= 1 }
          if (step === 0) return
          at = now
          apply(field, step)
        }
        el.addEventListener('wheel', onWheel, { passive: false })
        return () => el.removeEventListener('wheel', onWheel)
      }
      const hourRef = React.useRef(null)
      const minuteRef = React.useRef(null)
      React.useEffect(() => {
        const unbindHour = bindWheel(hourRef.current, 'hour')
        const unbindMinute = bindWheel(minuteRef.current, 'minute')
        return () => { unbindHour(); unbindMinute() }
      }, [])

      const fieldStyle = { ...INPUT_STYLE, width: 26, padding: '2px 2px', textAlign: 'center', fontVariantNumeric: 'tabular-nums' }
      const keyStep = (field) => (event) => {
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
        event.preventDefault()
        apply(field, event.key === 'ArrowUp' ? 1 : -1)
      }
      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 1 } },
        h('input', {
          ref: hourRef,
          value: hour,
          inputMode: 'numeric',
          spellCheck: false,
          'aria-label': `${label} 小时`,
          title: '滚轮 / ↑↓ 调小时，或直接输入',
          onChange: (event) => setHour(String(event.target.value).replace(/\D/g, '').slice(0, 2)),
          onBlur: normalize,
          onKeyDown: keyStep('hour'),
          style: fieldStyle,
        }),
        h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary,#5f6368)' } }, ':'),
        h('input', {
          ref: minuteRef,
          value: minute,
          inputMode: 'numeric',
          spellCheck: false,
          'aria-label': `${label} 分钟`,
          title: '滚轮 / ↑↓ 调分钟，或直接输入',
          onChange: (event) => setMinute(String(event.target.value).replace(/\D/g, '').slice(0, 2)),
          onBlur: normalize,
          onKeyDown: keyStep('minute'),
          style: fieldStyle,
        }),
      )
    }

    function DrawerStatus({ state, store: source }) {
      const [open, setOpen] = React.useState(false)
      const [draft, setDraft] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(null)
      const armed = state.armed !== false
      const window = state.window
      const config = state.config
      const typeLabel = typeLabelOf(window?.dayType)

      const startEdit = () => {
        const windows = config?.windows ?? { working: [], holiday: [] }
        const calendar = config?.calendar ?? {}
        setDraft({
          working: (windows.working ?? []).map((range) => ({ start: range.start, end: range.end })),
          holiday: (windows.holiday ?? []).map((range) => ({ start: range.start, end: range.end })),
          mode: calendar.mode === 'manual' ? 'manual' : 'auto',
          url: calendar.url ?? '',
          holidaysText: (calendar.holidays ?? []).join(', '),
          workdaysText: (calendar.workdays ?? []).join(', '),
        })
        setError(null)
        setOpen(true)
      }

      const hmInput = (value, onChange) => h(TimeField, { value, onChange, label: '谷时' })

      const rangeRow = (key, index, row) => h('div', {
        key: `${key}-${index}`,
        style: { display: 'flex', alignItems: 'center', gap: 4, marginTop: 4 },
      },
        hmInput(row.start, (value) => {
          const list = draft[key].map((entry, i) => (i === index ? { ...entry, start: value } : entry))
          setDraft({ ...draft, [key]: list })
        }),
        h('span', { style: { fontSize: 12 } }, '–'),
        hmInput(row.end, (value) => {
          const list = draft[key].map((entry, i) => (i === index ? { ...entry, end: value } : entry))
          setDraft({ ...draft, [key]: list })
        }),
        button({
          className: 'pvq-btn',
          title: '删除这一条',
          onClick: () => setDraft({ ...draft, [key]: draft[key].filter((_, i) => i !== index) }),
        }, '×'),
      )

      const windowsEditor = (key, label) => h('div', { style: { marginTop: 10 } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
          h('span', { style: { fontSize: 12, fontWeight: 500 } }, label),
          key === 'working' ? h('span', { style: LABEL_STYLE }, '滚轮↑↓/点击输入时段') : null,
          h('span', { style: LABEL_STYLE }, draft[key].length === 0 ? '（当天不设谷时）' : ''),
          h('span', { style: { flex: '1 1 auto' } }),
          button({
            className: 'pvq-btn',
            onClick: () => setDraft({ ...draft, [key]: [...draft[key], { start: '12:01', end: '13:50' }] }),
          }, '＋ 时段'),
        ),
        ...draft[key].map((row, index) => rangeRow(key, index, row)),
      )

      const calendarEditor = () => {
        const calendar = config?.calendar ?? {}
        return h('div', { style: { marginTop: 12, paddingTop: 10, borderTop: '1px dashed var(--dsw-alias-border-l1,rgba(0,0,0,.12))' } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
            h('span', { style: { fontSize: 12, fontWeight: 500 } }, '假期日历'),
            h('span', { style: LABEL_STYLE },
              calendar.updatedAt ? `已抓取 ${calendar.holidays?.length ?? 0} 个放假日 / ${calendar.workdays?.length ?? 0} 个调休日` : '尚未抓取，按周末判定'),
          ),
          h('div', { style: { display: 'flex', gap: 12, alignItems: 'center', marginTop: 6, fontSize: 12 } },
            h('label', { style: { display: 'flex', alignItems: 'center', gap: 4 } },
              h('input', {
                type: 'radio', name: 'pvq-cal-mode', checked: draft.mode === 'auto',
                onChange: () => setDraft({ ...draft, mode: 'auto' }),
              }),
              '自动抓取',
            ),
            h('label', { style: { display: 'flex', alignItems: 'center', gap: 4 } },
              h('input', {
                type: 'radio', name: 'pvq-cal-mode', checked: draft.mode === 'manual',
                onChange: () => setDraft({ ...draft, mode: 'manual' }),
              }),
              '手动',
            ),
            h('span', { style: { flex: '1 1 auto' } }),
            button({
              className: 'pvq-btn',
              disabled: busy || draft.mode !== 'auto',
              title: '立即按下面的地址抓取一次',
              onClick: async () => {
                setBusy(true)
                setError(null)
                try {
                  await source.run('calendarRefresh')
                } catch (failure) {
                  setError(typeof failure?.message === 'string' ? failure.message : '抓取失败')
                }
                setBusy(false)
              },
            }, '刷新'),
          ),
          draft.mode === 'auto'
            ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 4, marginTop: 6 } },
              h('span', { style: LABEL_STYLE }, '数据源'),
              h('input', {
                type: 'text',
                value: draft.url,
                onChange: (event) => setDraft({ ...draft, url: event.target.value }),
                placeholder: 'https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master/${year}.json',
                style: { ...INPUT_STYLE, flex: '1 1 auto' },
              }),
            )
            : h('div', null,
              h('div', { style: { ...LABEL_STYLE, marginTop: 6 } }, '放假日（YYYY-MM-DD，逗号或换行分隔）'),
              h('textarea', {
                value: draft.holidaysText,
                onChange: (event) => setDraft({ ...draft, holidaysText: event.target.value }),
                rows: 2,
                style: { ...INPUT_STYLE, width: '100%', boxSizing: 'border-box', resize: 'vertical', fontFamily: 'inherit' },
              }),
              h('div', { style: { ...LABEL_STYLE, marginTop: 4 } }, '调休上班日（周末但上班的日期）'),
              h('textarea', {
                value: draft.workdaysText,
                onChange: (event) => setDraft({ ...draft, workdaysText: event.target.value }),
                rows: 2,
                style: { ...INPUT_STYLE, width: '100%', boxSizing: 'border-box', resize: 'vertical', fontFamily: 'inherit' },
              }),
            ),
          calendar.lastError
            ? h('div', { style: { fontSize: 11, marginTop: 4, color: 'var(--dsw-alias-state-error-primary,#dc2626)' } }, `上次抓取失败：${calendar.lastError}`)
            : null,
        )
      }

      const save = async () => {
        if (draft === null) return
        const rows = [...draft.working, ...draft.holiday]
        if (rows.length === 0) {
          setError('至少保留一段谷时')
          return
        }
        if (rows.some((row) => !row.start || !row.end || row.start === row.end)) {
          setError('每段谷时的开始与结束不能相同')
          return
        }
        setBusy(true)
        setError(null)
        try {
          await source.run('config', {
            windows: { working: draft.working, holiday: draft.holiday },
            calendar: {
              mode: draft.mode,
              url: draft.url,
              holidays: splitList(draft.holidaysText),
              workdays: splitList(draft.workdaysText),
            },
          })
          setOpen(false)
        } catch (failure) {
          setError(typeof failure?.message === 'string' ? failure.message : '保存失败')
        }
        setBusy(false)
      }

      const summary = !state.ready || window === undefined
        ? '尚未连接宿主'
        : window.isValley
          ? `目前谷时 · 下段峰时（剩余 ${window.msToEndLabel ?? '--'}）`
          : `目前峰时 · 下段谷时（${window.msToStartLabel ?? '--'}后）`

      return h('div', { style: { padding: '12px 14px', borderBottom: '1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08))' } },
        // 左列放徽标与「设置谷时」，右列放状态行与时段行：两列由 grid 统一对齐，
        // 于是“目前峰时…”和“工作日：…”共享同一条左基准线，状态行也仍紧跟在徽标之后。
        h('div', {
          style: {
            display: 'grid', gridTemplateColumns: 'max-content 1fr',
            columnGap: 10, rowGap: 6, alignItems: 'center',
          },
        },
          h('span', { className: 'pvq-chip', style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, lineHeight: '18px', padding: '1px 8px', justifySelf: 'start' } },
            h('span', {
              className: 'pvq-dot ' + (armed && window !== undefined ? (window.isValley ? 'valley' : 'peak') : ''),
              style: { width: '6px', height: '6px' },
            }),
            typeLabel),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 } },
            h('span', { style: { flex: '1 1 auto', fontSize: 12, color: 'var(--dsw-alias-label-secondary,#5f6368)' } }, summary),
            button({
              className: 'pvq-btn',
              onClick: () => {
                const next = !armed
                source.patchLocal({ armed: next })
                source.run('setArmed', { armed: next }).catch(() => { void source.refresh() })
              },
              title: armed ? '关闭调度：峰时发送直接送出' : '开启调度：峰时发送先暂存',
            }, armed ? '关闭调度' : '开启调度'),
          ),
          open && draft !== null
            ? h('div', {
              style: {
                gridColumn: '1 / -1', marginTop: 4, padding: 10, borderRadius: 8,
                border: '1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08))',
                background: 'var(--dsw-alias-bg-base,#fafafa)',
              },
            },
              windowsEditor('working', '工作日谷时'),
              windowsEditor('holiday', '节假日谷时'),
              calendarEditor(),
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 12 } },
                button({ className: 'pvq-btn primary', disabled: busy, onClick: save }, busy ? '保存中…' : '保存'),
                button({ className: 'pvq-btn', disabled: busy, onClick: () => setOpen(false) }, '取消'),
                error ? h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-state-error-primary,#dc2626)', flex: '1 1 auto' } }, error) : null,
              ),
            )
            : h(React.Fragment, null,
              button({ className: 'pvq-btn', onClick: startEdit, style: { justifySelf: 'start' } }, '设置谷时'),
              h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2, fontSize: 11.5, lineHeight: '19px', color: 'var(--dsw-alias-label-secondary,#5f6368)' } },
                h('span', null, `工作日：${labelOfRanges(config?.windows?.working)}`),
                h('span', null, `节假日：${labelOfRanges(config?.windows?.holiday)}`),
              ),
            ),
        ),
      )
    }

    /**
     * Clamped message body: at most three lines. Instead of overlaying the pill
     * on the text (which used to hide half a character), the visible text is cut
     * at a character boundary that leaves room for the pill on the third line, so
     * the pill always sits at the end of the text and the hidden tail starts on a
     * whole character. Clicking the pill expands the full text.
     */
    const LONG_TEXT_LINES = 3
    const LONG_TEXT_LINE_HEIGHT = 19
    const LONG_TEXT_MEASURE_LIMIT = 4000

    function LongText({ text }) {
      const [open, setOpen] = React.useState(false)
      const [cut, setCut] = React.useState(null)
      const hostRef = React.useRef(null)

      React.useEffect(() => {
        if (open) return
        const host = hostRef.current
        if (host === null) return
        const width = host.clientWidth
        if (width <= 0) return
        if (text.length <= 100) { if (cut !== null) setCut(null); return }
        const style = window.getComputedStyle(host)
        const probe = document.createElement('div')
        probe.style.cssText = 'position:absolute;left:-10000px;top:0;visibility:hidden;pointer-events:none;' +
          `width:${width}px;font-family:${style.fontFamily};font-size:${style.fontSize};line-height:${style.lineHeight};` +
          'white-space:pre-wrap;word-break:break-word;'
        document.body.appendChild(probe)
        const slice = text.slice(0, LONG_TEXT_MEASURE_LIMIT)
        // 用文本节点而不是 innerHTML 拼测量内容：内容只当文字，永远不会被当成标签。
        const textNode = document.createTextNode('')
        const pillNode = document.createElement('span')
        pillNode.style.cssText = 'display:inline-block;font-size:11px;line-height:16px;padding:0 7px;margin-left:3px;border-radius:999px;background:rgba(127,127,127,.16);'
        pillNode.textContent = '···'
        probe.appendChild(textNode)
        probe.appendChild(pillNode)
        let nextCut = null
        try {
          const fits = (count) => {
            textNode.data = slice.slice(0, count).replace(/\s+$/, '')
            return probe.offsetHeight <= LONG_TEXT_LINE_HEIGHT * LONG_TEXT_LINES + 1
          }
          if (!fits(slice.length)) {
            let lo = 1
            let hi = slice.length
            while (lo <= hi) {
              const mid = (lo + hi) >> 1
              if (fits(mid)) { nextCut = mid; lo = mid + 1 } else hi = mid - 1
            }
          }
        } finally {
          probe.remove()
        }
        // 不要把代理对（emoji）切成半个字符。
        if (nextCut !== null && /[\uD800-\uDBFF]/.test(slice[nextCut - 1] ?? '')) nextCut -= 1
        if (nextCut !== cut) setCut(nextCut)
      }, [text, open, cut])

      const hidden = cut !== null && !open
      return h('div', {
        ref: hostRef,
        style: { fontSize: 12.5, lineHeight: '19px', color: 'var(--dsw-alias-label-primary,#1f2328)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
      },
        hidden ? text.slice(0, cut).replace(/\s+$/, '') : text,
        hidden
          ? h('button', { type: 'button', className: 'pvq-more', title: '展开全文', 'aria-label': '展开全文', onClick: () => setOpen(true) }, '···')
          : null,
        open
          ? h('button', { type: 'button', className: 'pvq-more', title: '收起', onClick: () => setOpen(false) }, '收起')
          : null,
      )
    }

    function QueueRow({ item, store: source, busy, onAction, hideSession }) {
      const clickable = item.status !== 'dispatching'
      // 优先显示完整正文：宿主的 preview 只存前 200 字，用来兜底永远够。
      const body = typeof item.text === 'string' && item.text.trim() !== '' ? item.text : (item.preview || '(空)')
      const title = TITLES.get(item.sessionId) ?? item.sessionTitle ?? shortId(item.sessionId)
      const when = formatClock(item.createdAt)
      return h('li', {
        className: 'pvq-item',
        style: {
          display: 'flex', flexDirection: 'column', gap: 4,
          padding: hideSession === true ? '9px 14px 9px 34px' : '9px 14px', borderBottom: '1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.06))',
        },
      },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
          hideSession === true ? null : h('span', { className: 'pvq-chip', title: item.sessionId }, title),
          h('span', { style: { flex: '1 1 auto' } }),
        ),
        h(LongText, { text: body }),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
          h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary,#9aa0a6)' } }, when),
          item.error ? h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-state-error-primary,#dc2626)', flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: item.error }, item.error) : h('span', { style: { flex: '1 1 auto' } }),
          clickable && item.status !== 'done'
            ? button({ className: 'pvq-btn', disabled: busy === item.id, onClick: () => onAction(item) }, '立即发送')
            : null,
          h('span', { className: `pvq-badge ${item.status}` }, STATUS_TEXT[item.status] ?? item.status),
          // 派发中的条目也能删：宿主会把它标记为已取消，落地时不会回显成已发送。
          button({ className: 'pvq-btn danger', disabled: busy === item.id, onClick: () => onAction(item, 'remove') }, '删除'),
        ),
      )
    }

    function Drawer(props) {
      const { store: source } = props
      const state = useStore(source)
      const [busy, setBusy] = React.useState(null)
      const [notice, setNotice] = React.useState(null)
      const [filter, setFilter] = React.useState('queued')
      const [expanded, setExpanded] = React.useState(() => new Set())

      React.useEffect(() => {
        if (!source.getSnapshot().ready) void source.refresh()
        // While the list is on screen, converge quickly even if an older module
        // instance owns the interception patch.
        const id = window.setInterval(() => { void source.refresh() }, 5000)
        return () => window.clearInterval(id)
      }, [])

      // 观测：从快照更新到这次渲染落地的间隔，用来区分「接口慢」和「渲染慢」。
      React.useEffect(() => {
        if (typeof state.updatedAt === 'number') trace('ui', { sinceUpdate: Date.now() - state.updatedAt })
      }, [state.updatedAt])

      const items = (state.items ?? []).slice().sort((a, b) => a.createdAt - b.createdAt)
      const isPending = (status) => status === 'queued' || status === 'dispatching'
      const groups = {
        queued: items.filter((item) => isPending(item.status)),
        done: items.filter((item) => item.status === 'done'),
        failed: items.filter((item) => item.status === 'failed' || item.status === 'cancelled'),
      }
      const shown = groups[filter] ?? groups.queued
      // 「已发送」按对话归并：同一会话的发送记录收进一组，组头显示会话标题与条数。
      // 组内与组间都以最新的在前：刚发出去的一条固定在最上面。
      const doneGroups = (list) => {
        const newestFirst = list.slice().sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
        const map = new Map()
        for (const item of newestFirst) {
          const key = String(item.sessionId ?? '')
          let group = map.get(key)
          if (group === undefined) {
            group = {
              sessionId: key,
              title: TITLES.get(key) ?? item.sessionTitle ?? (key === '' ? '未知会话' : shortId(key)),
              items: [],
            }
            map.set(key, group)
          }
          group.items.push(item)
        }
        return [...map.values()].sort((a, b) => (b.items[0]?.createdAt ?? 0) - (a.items[0]?.createdAt ?? 0))
      }
      const emptyText = filter === 'done'
        ? '还没有已发送的记录。'
        : filter === 'failed'
          ? '没有失败或已取消的记录。'
          : '等待清单是空的。峰时发送的提示词会自动暂存到这里，谷时开始后自动发出。'

      const act = async (item, kind) => {
        if (busy !== null) return
        setBusy(item.id)
        setNotice(null)
        trace('click', { op: kind, id: item.id })
        // 乐观移除：界面先动，宿主返回后再以真实快照为准（失败后 refresh 还原）。
        if (kind === 'remove') {
          const current = source.getSnapshot().items ?? []
          source.patchLocal({ items: current.filter((row) => row.id !== item.id) })
        }
        const startedAt = performance.now()
        try {
          const result = kind === 'remove'
            ? await source.run('remove', { id: item.id })
            : await source.run('dispatchNow', { id: item.id })
          trace('drawer', { op: kind, id: item.id, ms: Math.round(performance.now() - startedAt), ok: true })
          if (typeof result?.warning === 'string') setNotice(result.warning)
        } catch (error) {
          trace('drawer', { op: kind, id: item.id, ms: Math.round(performance.now() - startedAt), ok: false, error: String(error?.message ?? error) })
          setNotice(typeof error?.message === 'string' ? error.message : '操作失败')
          // 失败后强制回读一次真实状态，避免界面停在过期条目上。
          void source.refresh()
        } finally {
          setBusy(null)
        }
      }

      React.useEffect(() => {
        if (notice === null) return undefined
        const timer = setTimeout(() => setNotice(null), 6000)
        return () => clearTimeout(timer)
      }, [notice])

      /**
       * The app's own sidebar switches conversations through the `uiWorkspace`
       * service (`openSession`). Resolve it defensively: a missing inject or a
       * throwing service getter must never make the click look like a no-op.
       */
      function resolveNavigation() {
        const tried = []
        try {
          const host = rootContext
          if (host === undefined) return { navigation: undefined, tried }
          try {
            const direct = host.uiWorkspace
            tried.push('ctx.uiWorkspace')
            if (direct && typeof direct.openSession === 'function') return { navigation: direct, tried }
          } catch (error) { tried.push('ctx.uiWorkspace:throw') }
          if (typeof host.get === 'function') {
            for (const key of ['uiWorkspace', 'workspaceNavigation', 'workspace', 'uiSession']) {
              try {
                const service = host.get(key)
                tried.push('get:' + key)
                if (service && typeof service.openSession === 'function') return { navigation: service, tried }
              } catch (error) { tried.push('get:' + key + ':throw') }
            }
          }
        } catch (error) {
          tried.push('outer:' + String(error?.message ?? error))
        }
        return { navigation: undefined, tried }
      }

      /** Current conversation of the main panel, read from the navigation service. */
      function mainSessionOf(navigation) {
        try {
          const reference = navigation?.mainReference
          if (reference && typeof reference.sessionId === 'string') return reference.sessionId
          const selection = navigation?.selection
          const snapshot = typeof selection?.getSnapshot === 'function' ? selection.getSnapshot() : undefined
          if (snapshot && typeof snapshot.sessionId === 'string') return snapshot.sessionId
        } catch (error) { /* unknown shape: report undefined */ }
        return undefined
      }

      /**
       * Jump to the item's conversation. `openSession` is what the sidebar itself
       * calls; if the visible conversation still points elsewhere we try the
       * object form and the internal `replaceMain` as fallbacks. The toast always
       * says what actually happened, so a failed jump is visible instead of silent.
       */
      function jump(item) {
        const { navigation, tried } = resolveNavigation()
        if (navigation === undefined) {
          trace('jump', { id: item.id, ok: false, reason: 'no-navigation', tried })
          setNotice('未找到界面导航服务（uiWorkspace）。请重启桌面端后重试；仍失败请把此提示反馈给我。')
          return
        }
        const target = String(item.sessionId ?? '')
        if (target === '') {
          setNotice('这条记录没有关联对话，无法跳转')
          return
        }
        const before = mainSessionOf(navigation)
        const apply = (label, run) => {
          try {
            run()
            return { label, ok: true }
          } catch (error) {
            trace('jump', { id: item.id, step: label, ok: false, error: String(error?.message ?? error) })
            return { label, ok: false, error: String(error?.message ?? error) }
          }
        }
        apply('openSession(string)', () => navigation.openSession(target))
        let after = mainSessionOf(navigation)
        if (after !== target) {
          apply('openSession(target)', () => navigation.openSession({ sessionId: target }))
          after = mainSessionOf(navigation)
        }
        if (after !== target && typeof navigation.replaceMain === 'function') {
          apply('replaceMain', () => navigation.replaceMain({ sessionId: target }, new AbortController().signal, 'reveal'))
          after = mainSessionOf(navigation)
        }
        trace('jump', { id: item.id, ok: after === target, before, after, target, tried })
        if (after === target) {
          setNotice(before === target ? '已在该对话中' : '已跳转到该对话')
        } else {
          setNotice(after === before
            ? `跳转未生效（界面仍停留在当前对话）`
            : `已请求跳转，但界面停在 ${shortId(after)}`)
        }
      }

      const tab = (key, label, count) => button({
        className: 'pvq-tab' + (filter === key ? ' active' : ''),
        onClick: () => setFilter(key),
        'aria-pressed': filter === key,
      }, `${label} ${count}`)

      return h('div', {
        style: {
          display: 'flex', flexDirection: 'column', height: '100%', width: '100%',
          background: 'var(--dsw-alias-bg-layer-1,#fff)', color: 'var(--dsw-alias-label-primary,#1f2328)',
        },
      },
        h(SharedStyle),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '11px 14px', borderBottom: '1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08))' } },
          h('span', { style: { fontSize: 13, fontWeight: 600 } }, '峰谷调度'),
          h('span', { style: { flex: '1 1 auto' } }),
          button({
            className: 'pvq-btn pvq-close',
            style: { marginRight: 0 },
            onClick: () => { closeDrawer() },
            title: '关闭清单',
            'aria-label': '关闭清单',
          }, '×'),
        ),
        h(DrawerStatus, { state, store: source }),
        notice
          ? h('div', { style: { padding: '6px 14px', fontSize: 11, color: typeof notice === 'string' && notice.startsWith('已') ? 'var(--dsw-alias-state-success-primary,#1a7f37)' : 'var(--dsw-alias-state-error-primary,#dc2626)' } }, notice)
          : null,
        h('div', { style: { flex: '1 1 auto', overflowY: 'auto' } },
          shown.length === 0
            ? h('div', { style: { padding: '28px 18px', textAlign: 'center', fontSize: 12, lineHeight: '20px', color: 'var(--dsw-alias-label-secondary,#9aa0a6)' } },
              state.error ? `宿主未响应：${state.error}` : emptyText)
            : filter === 'done'
              ? doneGroups(shown).map((group) => {
                const isOpen = expanded.has(group.sessionId)
                const toggle = () => setExpanded((previous) => {
                  const next = new Set(previous)
                  if (next.has(group.sessionId)) next.delete(group.sessionId)
                  else next.add(group.sessionId)
                  return next
                })
                return h('section', { key: group.sessionId, style: { borderBottom: '1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.06))' } },
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, padding: '8px 10px 4px', fontSize: 12, color: 'var(--dsw-alias-label-secondary,#5f6368)' } },
                    h('span', { style: { flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 500 }, title: group.title }, group.title),
                    h('span', null, `${group.items.length} 条`),
                    h('button', { className: 'pvq-btn', style: { padding: '0 6px' }, onClick: () => jump({ id: `group:${group.sessionId}`, sessionId: group.sessionId }) }, '跳转到对话'),
                    h('button', { className: 'pvq-btn', style: { padding: '0 6px' }, 'aria-expanded': isOpen, onClick: toggle }, isOpen ? '收起' : '展开'),
                  ),
                  isOpen
                    ? h('ul', { style: { listStyle: 'none', margin: 0, padding: 0 } },
                      group.items.map((item) => h(QueueRow, { key: item.id, item, store: source, busy, onAction: act, hideSession: true })))
                    : h('ul', { style: { listStyle: 'none', margin: 0, padding: 0 } },
                      group.items.slice(0, 1).map((item) => h(QueueRow, { key: item.id, item, store: source, busy, onAction: act, hideSession: true }))),
                )
              })
              : h('ul', { style: { listStyle: 'none', margin: 0, padding: 0 } },
                shown.map((item) => h(QueueRow, { key: item.id, item, store: source, busy, onAction: act }))),
        ),
        h('div', { style: { display: 'flex', gap: 4, alignItems: 'center', padding: '9px 10px', borderTop: '1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08))' } },
          tab('queued', '等待中', state.counts?.queued ?? 0),
          tab('done', '已发送', state.counts?.done ?? 0),
          tab('failed', '失败', state.counts?.failed ?? 0),
          h('span', { style: { flex: '1 1 auto' } }),
          button({ className: 'pvq-btn', onClick: () => { source.run('clearFinished').catch((error) => setNotice(String(error?.message ?? error))) } }, '清空历史'),
        ),
      )
    }

    /**
     * Drawer visibility travels through a window event. The dock and the overlay
     * are two separate slot entries, and a module-scoped flag silently breaks as
     * soon as the page keeps two evaluations of this module alive (hot reload,
     * duplicated bundle). A window event reaches whichever copy drew the panel.
     */
    const DRAWER_EVENT = 'dsh:peak-valley:drawer'
    /** Latest session id rendered by the composer dock; used to explain no-op jumps. */
    let activeSessionId = null
    function setDrawerOpen(open) {
      try {
        window.dispatchEvent(new CustomEvent(DRAWER_EVENT, { detail: { open: open === true } }))
      } catch { /* no event target: keep the UI silent rather than throwing in a click */ }
    }
    function openDrawer() { setDrawerOpen(true) }
    function closeDrawer() { setDrawerOpen(false) }

    const PANEL_WIDTH = 400

    /**
     * The drawer lives in `shell.overlay`, which is a frame-wide floating layer.
     * To keep it from covering the conversation we reserve the same width on the
     * frame's right edge (the frame is the grid container that holds every
     * column), so the conversation column gives way instead of being overlapped.
     */
    function DrawerHost(props) {
      const [open, setOpen] = React.useState(false)
      React.useEffect(() => {
        const onToggle = (event) => setOpen(event?.detail?.open === true)
        const onKey = (event) => { if (event?.key === 'Escape') setOpen(false) }
        window.addEventListener(DRAWER_EVENT, onToggle)
        window.addEventListener('keydown', onKey)
        return () => {
          window.removeEventListener(DRAWER_EVENT, onToggle)
          window.removeEventListener('keydown', onKey)
        }
      }, [])
      React.useEffect(() => {
        if (typeof document === 'undefined') return undefined
        // 抽屉关着时不去碰根容器的内联样式，免得影响宿主或其他插件。
        if (!open) return undefined
        // The frame owns the app grid. `[data-rightbar-col]` is only present while
        // that column renders, so fall back to the frame's own always-on data
        // attributes before giving up and reserving the width on <body>.
        const rightbar = document.querySelector('[data-rightbar-col]')
        const frame = (rightbar?.parentElement instanceof HTMLElement && rightbar.parentElement)
          || document.querySelector('[data-rightbar-collapsed]')
          || document.querySelector('[data-sidebar-collapsed]')
          || document.querySelector('.frame')
          || document.body
        if (!(frame instanceof HTMLElement)) return undefined
        const before = frame.style.paddingRight
        const beforeTransition = frame.style.transition
        const reserve = open ? `${PANEL_WIDTH}px` : before
        frame.style.transition = 'padding-right 160ms ease'
        frame.style.paddingRight = reserve
        return () => {
          frame.style.paddingRight = before
          frame.style.transition = beforeTransition
        }
      }, [open])
      if (!open) return null
      return h('section', {
        className: 'pvq-panel',
        role: 'dialog',
        'aria-label': '峰谷等待清单',
      }, h(Drawer, props))
    }

    // --------------------------------------------------------- interception ---

    /**
     * Wrap the shared conversation prototype once. Peak-time submissions with
     * plain text and no attachment are queued on the Host and reported as a
     * normal admit, so the composer clears; everything else keeps its path.
     */
    function findSendSessionOwner(conversation) {
      let owner = Object.getPrototypeOf(conversation)
      while (owner !== null && !Object.getOwnPropertyDescriptor(owner, 'sendSession')) {
        owner = Object.getPrototypeOf(owner)
      }
      return owner
    }

    function installInterceptor(ctx, conversation) {
      // Walk up until the object that actually owns `sendSession`; patching there
      // covers every instance of the shipped service class.
      const owner = findSendSessionOwner(conversation)
      if (owner === null || typeof owner.sendSession !== 'function') return null
      if (owner.__peakValleyPatched === true) return null
      const originalDescriptor = Object.getOwnPropertyDescriptor(owner, 'sendSession')
      const original = owner.sendSession
      const patched = function sendSession(session, text, attachmentIds, mode, signal, accept) {
        const attachments = Array.isArray(attachmentIds) ? attachmentIds : []
        const body = typeof text === 'string' ? text : ''
        const snapshot = store.getSnapshot()
        const skip = attachments.length > 0 || mode === 'steer' || body.trim() === '' || snapshot.armed === false
        trace('send', {
          skip,
          armed: snapshot.armed,
          ready: snapshot.ready,
          isValley: snapshot.window?.isValley ?? null,
          mode: mode ?? null,
          attachments: attachments.length,
          textLength: body.length,
        })
        if (skip) return original.call(this, session, text, attachmentIds, mode, signal, accept)
        const self = this
        return (async () => {
          try {
            const startedAt = performance.now()
            // The shared cache is refreshed every 15s, so a normal send stays at
            // one round trip; only an idle cache costs an extra state fetch.
            const state = await store.ensureFresh()
            trace('fresh', {
              armed: state.armed,
              isValley: state.window?.isValley ?? null,
              error: state.error ?? null,
              ms: Math.round(performance.now() - startedAt),
            })
            // 宿主不可达 / 状态未知时不要冒进：直接走原发送链路，别让用户等一次
            // 注定失败的网络往返；提交已被取消也同样放行。
            if (!state.ok || state.error !== null || signal?.aborted === true) {
              return original.call(self, session, text, attachmentIds, mode, signal, accept)
            }
            if (state.armed === false || state.window?.isValley === true) {
              return original.call(self, session, text, attachmentIds, mode, signal, accept)
            }
            const sessionId = typeof session?.sessionId === 'string' ? session.sessionId : ''
            if (sessionId === '') return original.call(self, session, text, attachmentIds, mode, signal, accept)
            const enqueueAt = performance.now()
            const result = await store.run('enqueue', {
              sessionId,
              text: body,
              sessionTitle: TITLES.get(sessionId) ?? null,
            })
            trace('enqueued', {
              sessionId,
              ok: result?.ok === true,
              ms: Math.round(performance.now() - enqueueAt),
              totalMs: Math.round(performance.now() - startedAt),
            })
            if (result?.ok === true) return { kind: 'success' }
          } catch (error) {
            trace('failed', { message: String(error?.message ?? error) })
            // Host unreachable: never lose the prompt, fall through to a normal send.
          }
          return original.call(self, session, text, attachmentIds, mode, signal, accept)
        })()
      }
      Object.defineProperty(owner, 'sendSession', { value: patched, configurable: true, writable: true })
      Object.defineProperty(owner, '__peakValleyPatched', { value: true, configurable: true })
      trace('install', { ok: true, owner: owner?.constructor?.name ?? 'unknown' })
      return () => {
        // 标记也要清掉，否则插件停用后重新启用时新实例永远以为「已经打过补丁」。
        if (owner.__peakValleyPatched === true) delete owner.__peakValleyPatched
        if (owner.sendSession !== patched) return
        if (originalDescriptor !== undefined) Object.defineProperty(owner, 'sendSession', originalDescriptor)
        else delete owner.sendSession
      }
    }

    return {
      inject: ['slots', 'conversation', 'std:timer', 'uiWorkspace'],
      apply(ctx) {
        rootContext = ctx
        const conversation = ctx.conversation ?? ctx.get('conversation')
        const directWorkspace = (() => { try { return ctx.uiWorkspace } catch { return undefined } })()
        const fetchedWorkspace = typeof ctx.get === 'function' ? (() => { try { return ctx.get('uiWorkspace') } catch { return undefined } })() : undefined
        trace('apply', {
          hasConversation: conversation !== undefined,
          directWorkspace: directWorkspace !== undefined,
          directOpen: typeof directWorkspace?.openSession === 'function',
          fetchedWorkspace: fetchedWorkspace !== undefined,
        })
        if (conversation !== undefined) {
          // Patch synchronously: an effect may not have run before the first
          // composer submit, and a service rebuild can drop the previous patch.
          let unpatch = null
          const ensurePatched = () => {
            const owner = findSendSessionOwner(conversation)
            if (owner !== null && owner.__peakValleyPatched === true) return
            try {
              const cleanup = installInterceptor(ctx, conversation)
              if (typeof cleanup === 'function') {
                if (typeof unpatch === 'function') unpatch()
                unpatch = cleanup
              }
            } catch (error) {
              trace('patchError', { message: String(error?.message ?? error) })
            }
          }
          ensurePatched()
          ctx.effect(() => {
            let attempts = 0
            const timer = ctx.setInterval(() => {
              attempts += 1
              if (attempts > 30) { if (typeof timer === 'function') timer(); return }
              ensurePatched()
            }, 1000)
            return () => {
              if (typeof timer === 'function') timer()
              // 停用/热重载时把原型还回去，别让已卸载模块的闭包继续劫持发送。
              if (typeof unpatch === 'function') { unpatch(); unpatch = null }
            }
          })
        }

        // Keep the shared snapshot warm so the interceptor decides without a round trip.
        ctx.effect(() => ctx.setInterval(() => { void store.refresh() }, 15000))
        ctx.effect(() => { void store.refresh(); return () => {} })
        // 观测：把未捕获异常也送到 trace.log，静默失效的提交才不会无迹可查。
        ctx.effect(() => {
          const report = (kind) => (event) => {
            const reason = event?.reason ?? event?.error ?? event?.message
            trace(kind, { message: String(reason?.message ?? reason ?? '') })
          }
          const onError = report('error')
          const onRejection = report('reject')
          window.addEventListener('error', onError)
          window.addEventListener('unhandledrejection', onRejection)
          return () => {
            window.removeEventListener('error', onError)
            window.removeEventListener('unhandledrejection', onRejection)
          }
        })

        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'peak-valley',
          order: 30,
          inject: () => ({ store }),
        }, PeakDock))

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'peak-valley-drawer',
          order: 60,
          inject: () => ({ store }),
        }, DrawerHost))
      },
    }
  },
})

