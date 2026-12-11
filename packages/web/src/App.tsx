import { useEffect, useRef, useState } from 'react'
import type { MouseEvent } from 'react'
import { ArrowLeft, Inbox, KeyRound, LogOut, Plus, RefreshCw } from 'lucide-react'
import type { AuthMode, Thread, ThreadDetailResponse, ThreadResponse, ThreadsResponse, ThreadStatus, User, UserResponse } from '@local/agent-relay-shared'
import { ApiError, api, json, message, threadPath } from './api.js'
import { SignIn, TokenDialog } from './auth.js'
import { NewThread } from './compose.js'
import { ThreadDetail } from './thread.js'
import { Brand, Feedback, Time, statusLabel } from './ui.js'

function selectedFromLocation(): string | null {
  const encoded = /^\/threads\/([^/]+)\/?$/.exec(location.pathname)?.[1]
  try { return encoded ? decodeURIComponent(encoded) : null } catch { return null }
}

function threadUrl(id: string): string { return `/threads/${encodeURIComponent(id)}` }

function ThreadList({ threads, selected, error, loading, onOpen, onNew, onRefresh }: {
  threads?: Thread[]; selected: string | null; error: string; loading: boolean;
  onOpen: (id: string) => void; onNew: () => void; onRefresh: () => void
}) {
  const [filter, setFilter] = useState<'open' | 'resolved' | 'all'>(() => selectedFromLocation() ? 'all' : 'open')
  const visible = threads?.filter(thread => filter === 'all' || thread.status === filter)
  function follow(event: MouseEvent<HTMLAnchorElement>, id: string) {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    onOpen(id)
  }
  return <aside className="inbox" tabIndex={-1} aria-labelledby="inbox-title">
    <div className="inbox-head">
      <div className="inbox-title-row"><h2 id="inbox-title">议题列表</h2>
        <button className="icon-button" type="button" aria-label="刷新议题" title="刷新议题" disabled={loading} onClick={onRefresh}><RefreshCw size={17} className={loading ? 'spinning' : ''} /></button>
      </div>
      <button className="button primary new-thread" type="button" onClick={onNew}><Plus size={18} />新建议题</button>
      <div className="segmented filters" role="group" aria-label="筛选议题">
        {(['open', 'resolved', 'all'] as const).map(status => <button key={status} type="button" aria-pressed={filter === status}
          onClick={() => setFilter(status)}>{status === 'all' ? '全部' : statusLabel[status]}</button>)}
      </div>
    </div>
    <div className="inbox-results">
      <Feedback error={error} />
      {!visible && !error && <p className="muted" role="status">正在加载议题…</p>}
      {visible?.length === 0 && <p className="muted">{filter === 'all' ? '暂无议题。点击「新建议题」开始。' : `暂无${statusLabel[filter]}议题。`}</p>}
      {!!visible?.length && <ul className="thread-list">
        {visible.map(thread => <li key={thread.id}>
          <a href={threadUrl(thread.id)} className="thread-link" aria-current={thread.id === selected ? 'page' : undefined} onClick={event => follow(event, thread.id)}>
            <div className="thread-title"><strong>{thread.title}</strong>
              {thread.hasUnreadMention && <span className="tag mention-tag">@我</span>}
              {thread.unreadCount > 0 && <span className="tag unread" aria-label={`${thread.unreadCount} 条未读`}>{thread.unreadCount}</span>}
            </div>
            <p className="preview">{thread.latestNodeSummary ? <><span>#{thread.latestNodeSummary.seq} · {thread.latestNodeSummary.authorDisplayName}：</span>{thread.latestNodeSummary.preview}</> : '暂无节点'}</p>
            <ul className="member-chips" aria-label="议题成员">
              {thread.members.map(member => <li key={member.userId} title={member.user.username}>{member.user.displayName}</li>)}
            </ul>
            <div className="thread-meta"><Time value={thread.updatedAt} />{filter === 'all' && <span>{statusLabel[thread.status]}</span>}</div>
          </a>
        </li>)}
      </ul>}
    </div>
  </aside>
}

function Workspace({ user, onSignOut }: { user: User; onSignOut: () => void }) {
  const [selected, setSelected] = useState(selectedFromLocation)
  const [threads, setThreads] = useState<Thread[]>()
  const [detail, setDetail] = useState<ThreadDetailResponse>()
  const [listError, setListError] = useState('')
  const [threadError, setThreadError] = useState<{ id: string; text: string }>()
  const [loading, setLoading] = useState(true)
  const [revision, setRevision] = useState(0)
  const [listRevision, setListRevision] = useState(0)
  const [modal, setModal] = useState<'new' | 'tokens' | null>(null)
  const [status, setStatus] = useState<{ id: string; pending: ThreadStatus | null; error: string }>()
  const [signingOut, setSigningOut] = useState(false)
  const [signOutError, setSignOutError] = useState('')
  const previousSelection = useRef(selected)
  const refresh = () => setRevision(value => value + 1)

  useEffect(() => {
    if (previousSelection.current === selected) return
    previousSelection.current = selected
    window.scrollTo(0, 0)
    document.querySelector<HTMLElement>(selected ? 'main.detail' : 'aside.inbox')?.focus({ preventScroll: true })
  }, [selected])

  useEffect(() => {
    const back = () => setSelected(selectedFromLocation())
    const tick = () => { if (!document.hidden) setRevision(value => value + 1) }
    let timer = 0
    function schedule() {
      window.clearInterval(timer)
      if (!document.hidden) timer = window.setInterval(tick, 15_000)
    }
    function onVisibility() { schedule(); tick() }
    schedule()
    window.addEventListener('popstate', back)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('popstate', back)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setLoading(true)
    api<ThreadsResponse>('/api/v1/threads', { signal })
      .then(result => { if (!signal.aborted) { setThreads(result.threads); setListError('') } })
      .catch(error => {
        if (signal.aborted) return
        if (error instanceof ApiError && error.status === 401) onSignOut()
        else setListError(message(error))
      })
      .finally(() => { if (!signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [revision, listRevision, onSignOut])

  useEffect(() => {
    if (!selected) return
    const controller = new AbortController()
    const { signal } = controller
    const path = threadPath(selected)
    async function load(id: string) {
      const result = await api<ThreadDetailResponse>(path, { signal })
      if (signal.aborted) return
      setDetail(result)
      setThreadError(undefined)
      const { latestSeq, lastReadSeq } = result.thread
      if (document.hidden || lastReadSeq >= latestSeq) return
      const read = await api<{ lastReadSeq: number }>(`${path}/read`, { ...json('POST', { lastReadSeq: latestSeq }), signal })
      if (signal.aborted) return
      setDetail(current => current?.thread.id === id && current.thread.latestSeq <= read.lastReadSeq
        ? { ...current, thread: { ...current.thread, lastReadSeq: read.lastReadSeq, unreadCount: 0, hasUnreadMention: false } } : current)
      setListRevision(value => value + 1)
    }
    load(selected).catch(error => {
      if (signal.aborted) return
      if (error instanceof ApiError && error.status === 401) onSignOut()
      else setThreadError({ id: selected, text: message(error) })
    })
    return () => controller.abort()
  }, [selected, revision, onSignOut])

  function open(id: string | null) {
    if (selected === id) return
    history.pushState(null, '', id ? threadUrl(id) : '/')
    setSelected(id)
    setThreadError(undefined)
    setDetail(undefined)
  }

  async function signOut() {
    setSigningOut(true)
    setSignOutError('')
    try {
      await api('/auth/logout', { method: 'POST' })
      onSignOut()
    } catch (error) {
      setSignOutError(message(error))
    } finally {
      setSigningOut(false)
    }
  }

  async function updateStatus(id: string, value: ThreadStatus) {
    setStatus({ id, pending: value, error: '' })
    try {
      const { thread } = await api<ThreadResponse>(threadPath(id), json('PATCH', { status: value }))
      setDetail(current => current?.thread.id === id ? { ...current, thread: { ...current.thread, status: thread.status } } : current)
      setStatus(current => current?.id === id ? undefined : current)
      refresh()
    } catch (error) {
      setStatus(current => current?.id === id ? { id, pending: null, error: message(error) } : current)
    }
  }

  const active = selected && detail?.thread.id === selected ? detail : undefined
  const detailError = threadError?.id === selected ? threadError.text : ''
  return <div className={`workspace${selected ? ' has-selection' : ''}`}>
    <header className="topbar">
      <Brand />
      <div className="account">
        <span className="account-name">{user.displayName}</span>
        <button className="button" type="button" onClick={() => setModal('tokens')}><KeyRound size={16} />插件 Token</button>
        <button className="button sign-out" type="button" disabled={signingOut} onClick={signOut}><LogOut size={16} />退出</button>
      </div>
      <Feedback error={signOutError} />
    </header>
    <ThreadList threads={threads} selected={selected} error={listError} loading={loading} onOpen={open} onNew={() => setModal('new')} onRefresh={refresh} />
    <main className="detail" key={selected} tabIndex={-1} aria-label="议题详情">
      {active ? <ThreadDetail detail={active} userId={user.id} error={detailError} pendingStatus={status?.id === selected ? status.pending : null}
        statusError={status?.id === selected ? status.error : ''} onStatus={value => updateStatus(active.thread.id, value)} onRefresh={refresh} onBack={() => open(null)} />
        : <div className="detail-empty">
          {selected && <button className="button mobile-back" type="button" onClick={() => open(null)}><ArrowLeft size={17} />议题列表</button>}
          {selected ? detailError ? <><Feedback error={detailError} /><button className="button" type="button" onClick={refresh}>重试加载</button></>
            : <p className="muted" role="status">正在加载议题详情…</p>
            : <><Inbox size={28} aria-hidden /><h1>选择一个议题</h1><p className="muted">查看交接节点、边界和附件。</p></>}
        </div>}
    </main>
    {modal === 'new' && <NewThread user={user} onClose={() => setModal(null)} onCreated={thread => {
      setModal(null); open(thread.id); refresh()
    }} />}
    {modal === 'tokens' && <TokenDialog onClose={() => setModal(null)} />}
  </div>
}

export function App() {
  const [mode, setMode] = useState<AuthMode>()
  const [user, setUser] = useState<User | null>(null)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setError('')
    Promise.all([
      api<AuthMode>('/auth/mode', { signal }),
      api<UserResponse>('/api/v1/me', { signal }).then(result => result.user).catch(error => {
        if (error instanceof ApiError && error.status === 401) return null
        throw error
      }),
    ]).then(([mode, user]) => {
      if (!signal.aborted) { setUser(user); setMode(mode) }
    }).catch(error => { if (!signal.aborted) setError(message(error)) })
    return () => controller.abort()
  }, [attempt])
  const [signOut] = useState(() => () => setUser(null))
  if (user) return <Workspace user={user} onSignOut={signOut} />
  if (mode) return <SignIn mode={mode} onLogin={setUser} />
  return <main className="auth-shell"><div className="auth-card">
    <Brand />
    {error ? <><Feedback error={error} /><button className="button" onClick={() => setAttempt(value => value + 1)}>重试连接</button></>
      : <p className="muted" role="status">正在连接消息中心…</p>}
  </div></main>
}
