import { useEffect, useMemo, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import type { V2DirectoryUser, V2MeUser, V2TaskDetailResponse, V2TaskSummary, V2TasksListResponse, V2UsersResponse } from '@local/agent-relay-shared'
import { ChevronRight, FolderTree, Layers, Plus, Settings2, UserPlus } from 'lucide-react'
import { api, json, message, requestKey } from './api.js'
import { field } from './packet.js'
import { AuditSection } from './audit.js'
import { Avatar, Dialog, Feedback } from './ui.js'

export function taskDepth(task: V2TaskSummary, byId: Map<string, V2TaskSummary>): number {
  let depth = 0
  let current = task
  const seen = new Set<string>()
  while (current.parentTaskId && !seen.has(current.id)) {
    seen.add(current.id)
    const parent = byId.get(current.parentTaskId)
    if (!parent) break
    depth += 1; current = parent
  }
  return depth
}

export function TaskPanel({ tasks, selected, onSelect, onManage, onCreate }: {
  tasks: V2TaskSummary[]; selected: string | null; onSelect: (id: string | null) => void; onManage: (task: V2TaskSummary) => void; onCreate: () => void
}) {
  const byId = useMemo(() => new Map(tasks.map(task => [task.id, task])), [tasks])
  const children = useMemo(() => {
    const result = new Map<string | null, V2TaskSummary[]>()
    for (const task of tasks) {
      const parentId = task.parentTaskId && byId.has(task.parentTaskId) ? task.parentTaskId : null
      result.set(parentId, [...(result.get(parentId) ?? []), task])
    }
    for (const group of result.values()) group.sort((a, b) => a.title.localeCompare(b.title, 'zh'))
    return result
  }, [byId, tasks])
  const parentIds = useMemo(() => new Set([...children].filter(([, group]) => group.length).map(([id]) => id).filter((id): id is string => id !== null)), [children])
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set())

  const render = (parentId: string | null, path: Set<string>, depth: number): ReactNode => (children.get(parentId) ?? []).flatMap(task => {
    if (path.has(task.id)) return []
    const hasChildren = parentIds.has(task.id)
    const nextPath = new Set(path).add(task.id)
    return [<div className="task-tree-node" key={task.id}>
      <div className="task-tree-row" style={{ paddingLeft: `${0.2 + depth * 0.95}rem` }}>
        {hasChildren ? (
          <button
            className="task-chevron"
            type="button"
            aria-label={collapsed.has(task.id) ? `展开 ${task.title}` : `折叠 ${task.title}`}
            aria-expanded={!collapsed.has(task.id)}
            onClick={() => setCollapsed(current => {
              const next = new Set(current)
              if (next.has(task.id)) next.delete(task.id)
              else next.add(task.id)
              return next
            })}
          >
            <ChevronRight size={14} />
          </button>
        ) : <span className="task-chevron-spacer" />}
        <button
          className={`task-choice${selected === task.id ? ' selected' : ''}`}
          type="button"
          onClick={() => onSelect(task.id)}
          title={`${task.title}${task.effectiveRole === 'admin' ? '（管理员）' : '（成员）'}${task.description ? ' · ' + task.description : ''}`}
        >
          <span className="task-choice-name">{task.title}</span>
          <span className="task-row-meta">
            {task.threadCount > 0 && <span className="task-count">{task.threadCount}</span>}
            {task.effectiveRole === 'admin' && <span className="role-dot admin" title="任务管理员" />}
          </span>
        </button>
      </div>
      {hasChildren && !collapsed.has(task.id) && <div className="task-tree-children">{render(task.id, nextPath, depth + 1)}</div>}
    </div>]
  })

  return <section className="task-panel" aria-labelledby="task-panel-title">
    <div className="task-panel-head">
      <h3 id="task-panel-title"><FolderTree size={14} aria-hidden />任务</h3>
      <div className="task-panel-actions">
        {selected && (
          <button className="button ghost xs" type="button" onClick={() => { const task = byId.get(selected); if (task) onManage(task) }}>
            <Settings2 size={13} />管理任务
          </button>
        )}
        <button className="button ghost xs" type="button" onClick={onCreate}><Plus size={13} />新建任务</button>
      </div>
    </div>
    <div className="task-tree-scroll">
      <button className={`task-choice all-tasks${selected === null ? ' selected' : ''}`} type="button" onClick={() => onSelect(null)}>
        <span className="task-choice-label"><Layers size={14} aria-hidden />全部议题</span>
      </button>
      {render(null, new Set(), 0)}
      {!tasks.length && <p className="muted task-empty">暂无可见任务，点击上方新建。</p>}
    </div>
  </section>
}

export function useTasks(enabled: boolean, revision = 0) {
  const [tasks, setTasks] = useState<V2TaskSummary[]>()
  const [error, setError] = useState('')
  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    api<V2TasksListResponse>('/api/v2/tasks', { signal: controller.signal }).then(result => { if (!controller.signal.aborted) setTasks(result.tasks) })
      .catch(error => { if (!controller.signal.aborted) setError(message(error)) })
    return () => controller.abort()
  }, [enabled, revision])
  return { tasks, error }
}

export function TaskDialog({ task, user, onClose, onChanged, onOpenTask }: {
  task?: V2TaskSummary; user: V2MeUser; onClose: () => void; onChanged: () => void; onOpenTask?: (task: V2TaskSummary) => void
}) {
  const [detail, setDetail] = useState<V2TaskDetailResponse>()
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [creating, setCreating] = useState(!task)
  const [directory, setDirectory] = useState<V2DirectoryUser[]>([])

  useEffect(() => {
    setCreating(!task)
    setDetail(undefined)
    setError('')
    setNotice('')
    if (!task) return
    const controller = new AbortController()
    api<V2TaskDetailResponse>(`/api/v2/tasks/${encodeURIComponent(task.id)}`, { signal: controller.signal }).then(setDetail)
      .catch(error => { if (!controller.signal.aborted) setError(message(error)) })
    return () => controller.abort()
  }, [task])

  useEffect(() => {
    if (!task || !detail?.capabilities.canManageMembers) return
    const controller = new AbortController()
    api<V2UsersResponse>('/api/v2/users', { signal: controller.signal }).then(result => { if (!controller.signal.aborted) setDirectory(result.users) })
      .catch(error => { if (!controller.signal.aborted) setError(message(error)) })
    return () => controller.abort()
  }, [detail?.capabilities.canManageMembers, task])

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    setBusy(true); setError('')
    try {
      await api('/api/v2/tasks', json('POST', {
        parentTaskId: task?.id ?? null,
        title: field(data, 'title').trim(),
        description: field(data, 'description').trim() || undefined,
      }, requestKey()))
      onChanged(); onClose()
    } catch (error) { setError(message(error)) } finally { setBusy(false) }
  }

  async function update(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!task) return
    const data = new FormData(event.currentTarget)
    setBusy(true); setError(''); setNotice('')
    try {
      await api(`/api/v2/tasks/${encodeURIComponent(task.id)}`, json('PATCH', {
        title: field(data, 'title').trim(),
        description: field(data, 'description').trim() || null,
      }))
      setDetail(await api<V2TaskDetailResponse>(`/api/v2/tasks/${encodeURIComponent(task.id)}`))
      onChanged()
      setNotice('任务信息已更新。')
    } catch (error) { setError(message(error)) } finally { setBusy(false) }
  }

  async function member(event: FormEvent<HTMLFormElement>) {
    const form = event.currentTarget
    event.preventDefault()
    if (!task) return
    const data = new FormData(form)
    setBusy(true); setError(''); setNotice('')
    try {
      await api(`/api/v2/tasks/${encodeURIComponent(task.id)}/members`, json('POST', {
        userId: field(data, 'userId').trim(),
        role: field(data, 'role'),
      }))
      setDetail(await api<V2TaskDetailResponse>(`/api/v2/tasks/${encodeURIComponent(task.id)}`))
      onChanged()
      form.reset()
    } catch (error) { setError(message(error)) } finally { setBusy(false) }
  }

  async function removeMember(userId: string) {
    if (!task || !window.confirm('确认移除该任务成员？')) return
    setBusy(true); setError(''); setNotice('')
    try {
      await api(`/api/v2/tasks/${encodeURIComponent(task.id)}/members/${encodeURIComponent(userId)}`, { method: 'DELETE' })
      setDetail(await api<V2TaskDetailResponse>(`/api/v2/tasks/${encodeURIComponent(task.id)}`))
      onChanged()
    } catch (error) { setError(message(error)) } finally { setBusy(false) }
  }

  const breadcrumb = detail?.ancestors.length ? detail.ancestors.map(a => a.title).join(' / ') : undefined

  return <Dialog
    title={creating ? (task ? `新建子任务：${task.title}` : '新建任务') : (detail?.task.title ?? task?.title ?? '任务')}
    subtitle={!creating ? breadcrumb : (task ? `上级任务：${task.title}` : '顶层任务，你会自动成为本地管理员')}
    onClose={onClose}
    busy={busy}
  >
    <Feedback error={error} />
    {notice && <p className="notice">{notice}</p>}

    {creating ? (
      <form className="stack" onSubmit={create}>
        <label>标题<input name="title" required maxLength={120} placeholder="如：单细胞数据质控" autoFocus /></label>
        <label>描述（可选）<textarea name="description" rows={3} maxLength={2000} placeholder="简述该任务的协作目标或成员范围" /></label>
        <div className="dialog-footer">
          {task && <button className="button ghost sm" type="button" disabled={busy} onClick={() => setCreating(false)}>返回任务</button>}
          <button className="button primary sm" disabled={busy}>创建任务</button>
        </div>
      </form>
    ) : !detail ? (
      <p className="muted" role="status">正在加载任务详情…</p>
    ) : (
      <div className="modal-sections">
        <section className="modal-section">
          <form className="stack-sm" onSubmit={update}>
            <label>标题<input name="title" defaultValue={detail.task.title} required disabled={!detail.capabilities.canEdit} /></label>
            <label>描述<textarea name="description" defaultValue={detail.task.description ?? ''} rows={2} placeholder="暂无描述" disabled={!detail.capabilities.canEdit} /></label>
            {(detail.capabilities.canEdit || detail.capabilities.canCreateChild) && (
              <div className="dialog-footer split">
                {detail.capabilities.canCreateChild
                  ? <button className="button sm" type="button" disabled={busy} onClick={() => setCreating(true)}><Plus size={14} />新建子任务</button>
                  : <span />}
                {detail.capabilities.canEdit && <button className="button primary sm" disabled={busy}>保存任务</button>}
              </div>
            )}
          </form>
        </section>

        <section className="modal-section task-members">
          <div className="section-head">
            <h3>任务成员</h3>
            <span className="count-pill">{detail.members.length}</span>
          </div>
          <ul className="entity-list">
            {detail.members.map(item => (
              <li key={item.userId} className="entity-row">
                <div className="entity-main">
                  <Avatar name={item.user.displayName} size="xs" />
                  <span className="entity-name">{item.user.displayName}</span>
                  <span className="entity-sub">@{item.user.username}</span>
                </div>
                <div className="entity-actions">
                  <span className={`pill ${item.role === 'admin' ? 'emerald' : 'neutral'}`}>{item.role === 'admin' ? '管理员' : '成员'}</span>
                  {detail.capabilities.canManageMembers && (
                    <button className="button ghost-danger xs" type="button" disabled={busy} onClick={() => removeMember(item.userId)}>移除</button>
                  )}
                </div>
              </li>
            ))}
          </ul>
          {detail.capabilities.canManageMembers && (
            <form className="inline-add-bar" onSubmit={member}>
              <select name="userId" aria-label="选择成员" required defaultValue="">
                <option value="" disabled>选择用户…</option>
                {directory.map(person => (
                  <option key={person.id} value={person.id}>{person.displayName} (@{person.username})</option>
                ))}
              </select>
              <select name="role" aria-label="成员角色" defaultValue="member" className="role-select">
                <option value="member">成员</option>
                <option value="admin">管理员</option>
              </select>
              <button className="button sm" disabled={busy}><UserPlus size={14} />添加或更新成员</button>
            </form>
          )}
        </section>

        {!!detail.children.length && (
          <section className="modal-section task-children">
            <div className="section-head">
              <h3>子任务</h3>
              <span className="count-pill">{detail.children.length}</span>
            </div>
            <div className="child-task-grid">
              {detail.children.map(child => (
                <button className="task-child-link" type="button" key={child.id} onClick={() => onOpenTask?.(child)}>
                  <span>{child.title}</span>
                  <span className={`pill ${child.effectiveRole === 'admin' ? 'emerald' : 'neutral'}`}>
                    {child.effectiveRole === 'admin' ? '管理员' : '成员'}
                  </span>
                </button>
              ))}
            </div>
          </section>
        )}

        {detail.capabilities.canManageMembers && (
          <section className="modal-section">
            <AuditSection key={detail.task.id} title="任务审计记录" endpoint={`/api/v2/tasks/${encodeURIComponent(detail.task.id)}/audit`} />
          </section>
        )}
      </div>
    )}
  </Dialog>
}
