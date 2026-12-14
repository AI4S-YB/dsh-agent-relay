const packageId = '@local/dsh-agent-relay'
const panelKind = 'agent-relay'
const errors = {
  credential_missing: '请在插件配置中绑定个人令牌。', authorization_required: '令牌已失效或没有权限。',
  owner_required: '需要本机所有者权限。', session_not_accessible: '请打开可访问的会话。',
  server_unavailable: '消息中心暂不可达。', confirmation_expired: '确认已过期。请重新预览。',
  configuration_conflict: '配置已更新。请刷新后重试。', attachment_unreadable: '附件路径不可读或文件已变化。',
  attachment_too_large: '附件总量超过 100 MiB。', attachment_changed: '附件已变化。请重新预览。',
  attachment_checksum_mismatch: '附件校验失败。', invalid_input: '请检查输入。',
  composer_busy: '输入框暂时无法插入内容。', invalid_recipient: '请检查收件人是否都属于议题。',
}
const statusLabels = { open: '进行中', resolved: '已解决', archived: '已归档' }
const emptySnapshot = Object.freeze({})
const noop = () => {}
const message = error => errors[error?.message] ?? '消息中心操作失败（' + (error?.message?.match(/^[a-z_/.-]+$/) ? error.message : '请重试') + '）。'
const button = (label, onClick, props = {}) => h('button', { type: 'button', onClick, ...props }, label)
const field = (label, element) => h('label', { className: 'ar-field' }, h('span', null, label), element)
const notice = (text, error = false) => text ? h('p', { role: error ? 'alert' : 'status' }, text) : null
const badge = text => h('span', { className: 'ar-badge' }, text)
const group = (...children) => h('div', { className: 'ar-row' }, ...children)
const lines = text => text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
const styles = h('style', null, [
  '.ar-panel,.ar-dock,.ar-card{color:var(--dsw-alias-label-primary,currentColor);font-size:14px;line-height:1.45;overflow-wrap:anywhere}',
  '.ar-panel{padding:12px;min-width:0;height:100%;overflow:auto;box-sizing:border-box}',
  '.ar-panel h2,.ar-panel h3,.ar-card h3{margin:.5em 0}.ar-panel h2{font-size:1.2em}.ar-panel h3{font-size:1em}',
  '.ar-panel button,.ar-panel input,.ar-panel textarea,.ar-panel select,.ar-dock button,.ar-card button{font:inherit;color:inherit;background:var(--dsw-alias-bg-layer-1,transparent);border:1px solid var(--dsw-alias-border-l1,#858585);border-radius:5px;padding:6px 8px;min-height:44px;box-sizing:border-box;max-width:100%}',
  '.ar-panel textarea,.ar-panel select,.ar-panel input:not([type=checkbox]){width:100%;min-width:0}',
  '.ar-panel button,.ar-dock button,.ar-card button,.ar-panel summary{cursor:pointer}.ar-panel button:disabled,.ar-dock button:disabled{opacity:.65;cursor:default}',
  '.ar-panel :focus-visible,.ar-dock :focus-visible,.ar-card :focus-visible{outline:2px solid currentColor;outline-offset:2px}',
  '.ar-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap}.ar-card,.ar-dock{border:1px solid var(--dsw-alias-border-l1,#858585);border-radius:5px;padding:8px;margin:8px 0}',
  '.ar-field{display:grid;gap:4px;margin:8px 0;min-width:0}.ar-badge{display:inline-block;padding:0 4px;border:1px solid currentColor;border-radius:5px;font-size:.85em;margin-inline:3px}',
  '.ar-panel pre{white-space:pre-wrap;font:inherit;overflow-wrap:anywhere}.ar-panel ul{padding-inline-start:1.5em}.ar-panel li{margin-block:5px}',
  '.ar-panel fieldset{min-width:0;margin:8px 0;padding:8px}.ar-panel [aria-pressed=true]{border-color:currentColor;font-weight:700}.ar-panel a{color:inherit;text-decoration:underline}',
].join(''))

function useRequest(load, key, revision) {
  const [request, set] = React.useState({ key: null })
  React.useEffect(() => {
    if (key === null) return
    const abort = new AbortController()
    set({ key, loading: true })
    load(abort.signal).then(data => { if (!abort.signal.aborted) set({ key, data }) },
      error => { if (!abort.signal.aborted) set({ key, error: message(error) }) })
    return () => abort.abort()
  }, [key, revision])
  return request.key === key ? request : { loading: key !== null }
}

function useJob() {
  const active = React.useRef(null)
  const [state, set] = React.useState({ busy: false })
  React.useEffect(() => () => active.current?.abort(), [])
  async function run(work, success, failure) {
    if (active.current) return
    const abort = new AbortController()
    active.current = abort
    set({ busy: true })
    try {
      const result = await work(abort.signal)
      if (!abort.signal.aborted) {
        success?.(result)
        set({ busy: false })
      }
    } catch (error) {
      if (!abort.signal.aborted) {
        failure?.(error)
        set({ busy: false, error: message(error) })
      }
    } finally { active.current = null }
  }
  return { ...state, run }
}

function DeltaBanner({ services, sessionId, inputActions, summary, onView, dock = false }) {
  const job = useJob()
  const { configured, linked } = summary
  if (!configured || !(linked?.behindCount > 0)) return null
  const latest = linked.latestNode
  function sync(deliver) {
    job.run(async signal => {
      const span = deliver === 'draft' ? inputActions?.captureInsertion?.() : undefined
      const value = await services.call('syncToSession', { sessionId, threadId: linked.threadId, mode: 'delta', deliver }, signal)
      signal.throwIfAborted()
      if (deliver === 'draft') insertion(inputActions, value, span)
    }, () => services.refresh())
  }
  return h('section', { className: 'ar-dock', 'aria-label': '议题新增进展' }, dock ? styles : null,
    group(h('span', null, '议题「' + linked.title + '」新增 ' + linked.behindCount + ' 条进展' +
      (latest ? '（#' + latest.seq + ' ' + latest.authorDisplayName + '：' + latest.preview + '）' : '')),
    button('一键同步增量（立即对齐）', () => sync('prompt'), { disabled: job.busy }),
    button('放入输入框', () => sync('draft'), { disabled: job.busy || !inputActions }),
    button('查看', () => onView(linked.threadId))),
    notice(job.error, true))
}

function createClientServices(ctx) {
  const lifetime = new AbortController()
  let version = 0
  const listeners = new Set()
  const polls = new Map()
  const mounted = ctx.sidebarRight.mounted
  const sessions = ctx.sessions.list
  const navigation = new Map()
  const emit = () => { version += 1; for (const listener of listeners) listener() }
  const subscribe = listener => {
    if (lifetime.signal.aborted) return noop
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  const useVersion = () => React.useSyncExternalStore(subscribe, () => version)
  const subscribeTo = store => listener => {
    if (lifetime.signal.aborted) return noop
    let listening = true
    const unsubscribe = store.subscribe(() => { if (listening && !lifetime.signal.aborted) listener() })
    return () => { listening = false; unsubscribe() }
  }
  const subscribeActive = subscribeTo(mounted)
  const subscribeSessions = subscribeTo(sessions)
  const activeSession = () => lifetime.signal.aborted ? undefined : mounted.getSnapshot()
  const useActive = () => React.useSyncExternalStore(subscribeActive, activeSession)
  const useSessions = () => React.useSyncExternalStore(subscribeSessions,
    () => lifetime.signal.aborted ? undefined : sessions.getSnapshot())
  async function call(method, request, signal) {
    const requestSignal = AbortSignal.any([lifetime.signal, signal, AbortSignal.timeout(180_000)])
    requestSignal.throwIfAborted()
    const reply = await ctx.connection.rpc.call('/api', 'agentRelay/' + method, { args: { request } }, requestSignal)
    requestSignal.throwIfAborted()
    if (!reply?.ok) throw new Error(reply?.error?.code ?? 'transport_unavailable')
    if (reply.value.outcome !== 'ok') throw new Error(reply.value.code)
    return reply.value
  }
  async function poll(sessionId, state) {
    if (state.pending || document.hidden || activeSession() !== sessionId) return
    const abort = new AbortController()
    state.pending = abort
    try {
      const status = state.status ?? await call('status', { sessionId }, abort.signal)
      abort.signal.throwIfAborted()
      state.status = status
      const summary = status.configured ? await call('pollSync', { sessionId }, abort.signal) : undefined
      if (!abort.signal.aborted) state.value = { ...state.status, ...summary }
    } catch (error) {
      if (!abort.signal.aborted) state.value = { ...state.status, error: message(error) }
    } finally {
      if (state.pending !== abort) return
      state.pending = null
      for (const listener of state.listeners) listener()
      clearTimeout(state.timer)
      if (!lifetime.signal.aborted && state.listeners.size && !document.hidden) state.timer = setTimeout(() => poll(sessionId, state),
        1000 * (state.status?.pollIntervalSeconds ?? 15))
    }
  }
  function usePoll(sessionId) {
    const get = () => polls.get(sessionId)?.value ?? emptySnapshot
    return React.useSyncExternalStore(React.useCallback(listener => {
      if (!sessionId || lifetime.signal.aborted) return noop
      const state = polls.get(sessionId) ?? { listeners: new Set() }
      polls.set(sessionId, state)
      state.listeners.add(listener)
      void poll(sessionId, state)
      return () => {
        state.listeners.delete(listener)
        if (state.listeners.size || polls.get(sessionId) !== state) return
        clearTimeout(state.timer)
        state.pending?.abort()
        state.pending = null
        polls.delete(sessionId)
      }
    }, [sessionId]), get)
  }
  function refresh(reset = false) {
    if (lifetime.signal.aborted) return
    for (const [sessionId, state] of polls) {
      clearTimeout(state.timer)
      if (reset) {
        state.pending?.abort()
        state.pending = null
        state.status = undefined
        state.value = emptySnapshot
      }
      void poll(sessionId, state)
    }
    emit()
  }
  const focus = () => refresh()
  const visibility = () => {
    if (document.hidden) for (const state of polls.values()) clearTimeout(state.timer)
    else refresh()
  }
  ctx.on('connection/reset', () => refresh(true))
  ctx.effect(() => {
    const unsubscribe = subscribeActive(() => refresh())
    window.addEventListener('focus', focus)
    document.addEventListener('visibilitychange', visibility)
    return () => {
      lifetime.abort()
      unsubscribe()
      window.removeEventListener('focus', focus)
      document.removeEventListener('visibilitychange', visibility)
      for (const state of polls.values()) {
        state.pending?.abort()
        state.pending = null
        clearTimeout(state.timer)
      }
      polls.clear()
      listeners.clear()
      navigation.clear()
    }
  })
  return { call, refresh, useActive, useSessions, usePoll, useVersion, navigation,
    open(sessionId = activeSession(), threadId) {
      if (!sessionId || sessionId !== activeSession()) return
      if (threadId) navigation.set(sessionId, { threadId })
      ctx.sidebarRight.openTab(panelKind)
      emit()
    },
  }
}

function randomKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}

function insertion(actions, result, span) {
  if (actions?.insertQuote?.(result.envelopeText, result.quoteSummary)) return
  if (actions?.insertText && span) {
    if (actions.insertText(result.envelopeText, span)) return
  } else if (actions?.setDraft) {
    actions.setDraft(result.envelopeText)
    return
  }
  throw new Error('composer_busy')
}
