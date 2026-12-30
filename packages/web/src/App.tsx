import { useEffect, useRef, useState } from 'react'
import type { MouseEvent } from 'react'
import { ArrowLeft, Inbox, KeyRound, LogOut, Plus, RefreshCw, Shield } from 'lucide-react'
import type { AuthMode, ThreadStatus, V2MeResponse, V2MeUser, V2TaskSummary, V2Thread, V2ThreadDetailResponse, V2ThreadsResponse } from '@local/agent-relay-shared'
import { ApiError, api, json, message, threadPath } from './api.js'
import { AccountDialog, SignIn } from './auth.js'
import { AdminDialog } from './admin.js'
import { Inbox as RequestInbox } from './inbox.js'
import { NewThread } from './compose.js'
import { TaskDialog, TaskPanel, useTasks } from './tasks.js'
import { ThreadDetail } from './thread.js'
import { Avatar, Brand, Feedback, Time, statusLabel } from './ui.js'

function selectedFromLocation(): string | null {
  const encoded = /^\/threads\/([^/]+)\/?$/.exec(location.pathname)?.[1]
  try { return encoded ? decodeURIComponent(encoded) : null } catch { return null }
}
function threadUrl(id: string): string { return `/threads/${encodeURIComponent(id)}` }

function ThreadList({ scopeTitle, threads, selected, error, loading, onOpen, onNew, onRefresh }: {
  scopeTitle: string; threads?: V2Thread[]; selected: string | null; error: string; loading: boolean
  onOpen: (id: string) => void; onNew: () => void; onRefresh: () => void
}) {
  const [filter, setFilter] = useState<'open' | 'resolved' | 'all'>(() => selectedFromLocation() ? 'all' : 'open')
  const visible = threads?.filter(thread => filter === 'all' || thread.status === filter)
  function follow(event: MouseEvent<HTMLAnchorElement>, id: string) {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
    event.preventDefault(); onOpen(id)
  }
  return <section className="thread-pane" tabIndex={-1} aria-labelledby="inbox-title">
    <div className="inbox-head">
      <div className="inbox-title-row">
        <div className="inbox-heading">
          <h2 id="inbox-title">{scopeTitle}</h2>
          {visible && <span className="count-pill">{visible.length}</span>}
        </div>
        <div className="inbox-actions">
          <button className="icon-button" type="button" aria-label="刷新议题" title="刷新议题" disabled={loading} onClick={onRefresh}>
            <RefreshCw size={15} className={loading ? 'spinning' : ''} />
          </button>
          <button className="button primary sm" type="button" onClick={onNew}><Plus size={15} />新建议题</button>
        </div>
      </div>
      <div className="segmented filters" role="group" aria-label="筛选议题">
        {(['open', 'resolved', 'all'] as const).map(status => (
          <button key={status} type="button" aria-pressed={filter === status} onClick={() => setFilter(status)}>
            {status === 'all' ? '全部' : statusLabel[status]}
          </button>
        ))}
      </div>
    </div>
    <div className="inbox-results">
      <Feedback error={error} />
      {!visible && !error && <p className="muted empty-hint" role="status">正在加载议题…</p>}
      {visible?.length === 0 && <p className="muted empty-hint">{filter === 'all' ? '暂无议题，点击「新建议题」开始协作。' : `暂无${statusLabel[filter]}议题。`}</p>}
      {!!visible?.length && <ul className="thread-list">
        {visible.map(thread => (
          <li key={thread.id}>
            <a href={threadUrl(thread.id)} className="thread-link" aria-current={thread.id === selected ? 'page' : undefined} onClick={event => follow(event, thread.id)}>
              <div className="thread-title">
                <strong>{thread.title}</strong>
                {thread.discussionMode === 'open' && <span className="mode-dot open" title="任务成员可参与" />}
                {thread.hasUnreadMention && <span className="tag mention-tag">@我</span>}
                {thread.unreadCount > 0 && <span className="tag unread" aria-label={`${thread.unreadCount} 条未读`}>{thread.unreadCount}</span>}
              </div>
              <p className="preview">
                {thread.latestNodeSummary
                  ? <><span>#{thread.latestNodeSummary.seq} {thread.latestNodeSummary.authorDisplayName}：</span>{thread.latestNodeSummary.preview}</>
                  : '暂无交接节点'}
              </p>
              <div className="thread-meta">
                <span className="thread-people">
                  {thread.members.slice(0, 3).map(member => member.user.displayName).join('、')}
                  {thread.members.length > 3 ? ` 等 ${thread.members.length} 人` : ''}
                </span>
                <span className="thread-time">
                  {filter === 'all' && <span className="meta-status">{statusLabel[thread.status]}</span>}
                  <Time value={thread.updatedAt} compact />
                </span>
              </div>
            </a>
          </li>
        ))}
      </ul>}
    </div>
  </section>
}

function Workspace({ user, mode, onSignOut }: { user: V2MeUser; mode: AuthMode; onSignOut: () => void }) {
  const [currentUser, setCurrentUser] = useState(user)
  const [selected, setSelected] = useState(selectedFromLocation)
  const [taskId, setTaskId] = useState<string | null>(null)
  const [threads, setThreads] = useState<V2Thread[]>()
  const [detail, setDetail] = useState<V2ThreadDetailResponse>()
  const [listError, setListError] = useState('')
  const [threadError, setThreadError] = useState<{ id: string; text: string }>()
  const [loading, setLoading] = useState(true)
  const [revision, setRevision] = useState(0)
  const [modal, setModal] = useState<'new' | 'account' | 'admin' | 'task' | null>(null)
  const [taskTarget, setTaskTarget] = useState<V2TaskSummary>()
  const [status, setStatus] = useState<{ id: string; pending: ThreadStatus | null; error: string }>()
  const [signingOut, setSigningOut] = useState(false)
  const [signOutError, setSignOutError] = useState('')
  const previousSelection = useRef(selected)
  const tasksResult = useTasks(true, revision)
  const taskData = { tasks: tasksResult.tasks ?? [] }
  const activeTask = taskId ? taskData.tasks.find(task => task.id === taskId) : undefined
  const refresh = () => setRevision(value => value + 1)

  useEffect(() => {
    if (previousSelection.current !== selected) {
      previousSelection.current = selected
      window.scrollTo(0, 0)
      document.querySelector<HTMLElement>(selected ? 'main.detail' : 'aside.inbox')?.focus({ preventScroll: true })
    }
  }, [selected])

  useEffect(() => {
    const back = () => setSelected(selectedFromLocation())
    const tick = () => { if (!document.hidden) refresh() }
    let timer = 0
    const schedule = () => { window.clearInterval(timer); if (!document.hidden) timer = window.setInterval(tick, 15_000) }
    const visibility = () => { schedule(); tick() }
    schedule()
    window.addEventListener('popstate', back)
    document.addEventListener('visibilitychange', visibility)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('popstate', back)
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    const query = taskId ? `?taskId=${encodeURIComponent(taskId)}&includeSubtree=true` : ''
    setLoading(true)
    api<V2ThreadsResponse>(`/api/v2/threads${query}`, { signal: controller.signal })
      .then(result => { setThreads(result.threads); setListError('') })
      .catch(error => {
        if (controller.signal.aborted) return
        if (error instanceof ApiError && error.status === 401) onSignOut()
        else setListError(message(error))
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [taskId, revision, onSignOut])

  useEffect(() => {
    if (!selected) return
    const controller = new AbortController()
    const path = threadPath(selected)
    async function load() {
      const result = await api<V2ThreadDetailResponse>(path, { signal: controller.signal })
      if (controller.signal.aborted) return
      setDetail(result)
      setThreadError(undefined)
      const { latestSeq, lastReadSeq } = result.thread
      if (document.hidden || lastReadSeq >= latestSeq) return
      await api(`${path}/read`, { ...json('POST', { lastReadSeq: latestSeq }), signal: controller.signal })
      if (!controller.signal.aborted) refresh()
    }
    load().catch(error => {
      if (controller.signal.aborted) return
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
  function openTask(task: V2TaskSummary) { setTaskTarget(task); setModal('task') }

  async function signOut() {
    setSigningOut(true); setSignOutError('')
    try { await api('/auth/logout', { method: 'POST' }); onSignOut() }
    catch (error) { setSignOutError(message(error)) }
    finally { setSigningOut(false) }
  }

  async function updateStatus(id: string, value: ThreadStatus) {
    setStatus({ id, pending: value, error: '' })
    try { await api(threadPath(id), json('PATCH', { status: value })); setStatus(undefined); refresh() }
    catch (error) { setStatus({ id, pending: null, error: message(error) }) }
  }

  const active = selected && detail?.thread.id === selected ? detail : undefined
  const detailError = threadError?.id === selected ? threadError.text : ''

  return <div className={`workspace${selected ? ' has-selection' : ''}`}>
    <header className="topbar">
      <Brand />
      <div className="account">
        <RequestInbox revision={revision} />
        {currentUser.systemRole === 'system_admin' && (
          <button className="button ghost sm" type="button" onClick={() => setModal('admin')}>
            <Shield size={15} />人员管理
          </button>
        )}
        <button className="button ghost sm" type="button" onClick={() => setModal('account')}>
          <KeyRound size={15} />账号与安全
        </button>
        <span className="account-divider" aria-hidden />
        <span className="account-pill" title={`@${currentUser.username}`}>
          <Avatar name={currentUser.displayName} size="xs" />
          <span className="account-name">{currentUser.displayName}</span>
        </span>
        <button className="button ghost sm sign-out" type="button" disabled={signingOut} onClick={signOut}>
          <LogOut size={15} />退出
        </button>
      </div>
      <Feedback error={signOutError} />
    </header>

    <aside className="inbox" tabIndex={-1} aria-label="任务与议题导航">
      <TaskPanel
        tasks={taskData.tasks}
        selected={taskId}
        onSelect={setTaskId}
        onManage={task => { setTaskTarget(task); setModal('task') }}
        onCreate={() => { setTaskTarget(undefined); setModal('task') }}
      />
      <ThreadList
        scopeTitle={activeTask ? activeTask.title : '全部议题'}
        threads={threads}
        selected={selected}
        error={listError}
        loading={loading}
        onOpen={open}
        onNew={() => setModal('new')}
        onRefresh={refresh}
      />
    </aside>

    <main className="detail" key={selected} tabIndex={-1} aria-label="议题详情">
      {active ? (
        <ThreadDetail
          detail={active}
          tasks={taskData.tasks}
          userId={currentUser.id}
          error={detailError}
          pendingStatus={status?.id === selected ? status.pending : null}
          statusError={status?.id === selected ? status.error : ''}
          onStatus={value => updateStatus(active.thread.id, value)}
          onRefresh={refresh}
          onBack={() => open(null)}
          onNewInTask={id => { setTaskId(id); setModal('new') }}
        />
      ) : (
        <div className="detail-empty">
          {selected && <button className="button sm mobile-back" type="button" onClick={() => open(null)}><ArrowLeft size={15} />议题列表</button>}
          {selected ? detailError ? (
            <><Feedback error={detailError} /><button className="button sm" type="button" onClick={refresh}>重试加载</button></>
          ) : (
            <p className="muted" role="status">正在加载议题详情…</p>
          ) : (
            <div className="empty-card">
              <span className="empty-icon"><Inbox size={24} aria-hidden /></span>
              <h1>选择一个议题开始协作</h1>
              <p className="muted">按左侧任务树筛选范围，查看交接结论、边界约定、文件版本与演进流。</p>
            </div>
          )}
        </div>
      )}
    </main>

    {modal === 'new' && (
      <NewThread
        user={currentUser}
        tasks={taskData.tasks}
        defaultTaskId={taskId ?? undefined}
        onClose={() => setModal(null)}
        onCreateTask={() => { setTaskTarget(undefined); setModal('task') }}
        onCreated={thread => { setModal(null); open(thread.id); refresh() }}
      />
    )}
    {modal === 'account' && <AccountDialog mode={mode} user={currentUser} onClose={() => setModal(null)} onUpdated={setCurrentUser} />}
    {modal === 'admin' && <AdminDialog user={currentUser} onClose={() => setModal(null)} />}
    {modal === 'task' && <TaskDialog task={taskTarget} user={currentUser} onClose={() => setModal(null)} onChanged={refresh} onOpenTask={openTask} />}
  </div>
}

export function App() {
  const [mode, setMode] = useState<AuthMode>()
  const [user, setUser] = useState<V2MeUser | null>(null)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setError('')
    Promise.all([
      api<AuthMode>('/auth/mode', { signal }),
      api<V2MeResponse>('/api/v2/me', { signal }).then(result => result.user).catch(error => {
        if (error instanceof ApiError && error.status === 401) return null
        throw error
      }),
    ]).then(([nextMode, nextUser]) => {
      if (!signal.aborted) { setMode(nextMode); setUser(nextUser) }
    }).catch(error => { if (!signal.aborted) setError(message(error)) })
    return () => controller.abort()
  }, [attempt])
  const signOut = () => setUser(null)
  if (user && mode) return <Workspace user={user} mode={mode} onSignOut={signOut} />
  if (mode) return <SignIn mode={mode} onLogin={setUser} />
  return <main className="auth-shell"><div className="auth-card">
    <Brand />
    {error ? <><Feedback error={error} /><button className="button sm" onClick={() => setAttempt(value => value + 1)}>重试连接</button></>
      : <p className="muted" role="status">正在连接消息中心…</p>}
  </div></main>
}
