import { useEffect, useMemo, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import type { V2DirectoryUser, V2MeUser, V2TaskDetailResponse, V2TaskSummary, V2TasksListResponse, V2UsersResponse } from '@local/agent-relay-shared'
import { api, json, message, requestKey } from './api.js'
import { field } from './packet.js'
import { ChevronRight } from 'lucide-react'
import { AuditSection } from './audit.js'
import { Dialog, Feedback } from './ui.js'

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
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  useEffect(() => setExpanded(current => {
    const next = new Set([...current].filter(id => parentIds.has(id)))
    for (const id of parentIds) if (!current.size || current.has(id)) next.add(id)
    return next
  }), [parentIds])
  const render = (parentId: string | null, path: Set<string>, depth: number): ReactNode => (children.get(parentId) ?? []).flatMap(task => {
    if (path.has(task.id)) return []
    const hasChildren = parentIds.has(task.id)
    const nextPath = new Set(path).add(task.id)
    return [<div className="task-tree-node" key={task.id}>
      <div className="task-tree-row" style={{ paddingLeft: `${.3 + depth * 1.1}rem` }}>
        {hasChildren ? <button className="task-chevron" type="button" aria-label={expanded.has(task.id) ? `折叠 ${task.title}` : `展开 ${task.title}`} aria-expanded={expanded.has(task.id)} onClick={() => setExpanded(current => { const next = new Set(current); if (next.has(task.id)) next.delete(task.id); else next.add(task.id); return next })}><ChevronRight size={16} /></button> : <span className="task-chevron-spacer" />}
        <button className={`task-choice${selected === task.id ? ' selected' : ''}`} type="button" onClick={() => onSelect(task.id)} title={task.description ?? undefined}><span>{task.title}</span><span className="task-row-meta"><small>{task.threadCount} 议题</small><span className="tag">{task.effectiveRole === 'admin' ? '管理员' : '成员'}</span></span></button>
      </div>
      {hasChildren && expanded.has(task.id) && <div className="task-tree-children">{render(task.id, nextPath, depth + 1)}</div>}
    </div>]
  })
  return <section className="task-panel" aria-labelledby="task-panel-title"><div className="task-panel-head"><h3 id="task-panel-title">任务</h3><div className="form-actions"><button className="button" type="button" onClick={onCreate}>新建任务</button>{selected && <button className="button" type="button" onClick={() => { const task = byId.get(selected); if (task) onManage(task) }}>管理任务</button>}</div></div>
    <button className={`task-choice all-tasks${selected === null ? ' selected' : ''}`} type="button" onClick={() => onSelect(null)}>全部议题</button>
    {render(null, new Set(), 0)}
    {!tasks.length && <p className="muted">暂无可见任务。先新建一个任务。</p>}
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

export function TaskDialog({ task, user, onClose, onChanged, onOpenTask }: { task?: V2TaskSummary; user: V2MeUser; onClose: () => void; onChanged: () => void; onOpenTask?: (task: V2TaskSummary) => void }) {
  const [detail, setDetail] = useState<V2TaskDetailResponse>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [creating, setCreating] = useState(!task)
  const [directory, setDirectory] = useState<V2DirectoryUser[]>([])
  useEffect(() => {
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
    event.preventDefault(); const data = new FormData(event.currentTarget); setBusy(true); setError('')
    try { await api('/api/v2/tasks', json('POST', { parentTaskId: task?.id ?? null, title: field(data, 'title').trim(), description: field(data, 'description').trim() || undefined }, requestKey())); onChanged(); onClose() }
    catch (error) { setError(message(error)) } finally { setBusy(false) }
  }
  async function update(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!task) return; const data = new FormData(event.currentTarget); setBusy(true); setError('')
    try { await api(`/api/v2/tasks/${encodeURIComponent(task.id)}`, json('PATCH', { title: field(data, 'title').trim(), description: field(data, 'description').trim() || null })); onChanged(); onClose() }
    catch (error) { setError(message(error)) } finally { setBusy(false) }
  }
  async function member(event: FormEvent<HTMLFormElement>) {
    const form = event.currentTarget
    event.preventDefault(); if (!task) return; const data = new FormData(form); setBusy(true); setError('')
    try { await api(`/api/v2/tasks/${encodeURIComponent(task.id)}/members`, json('POST', { userId: field(data, 'userId').trim(), role: field(data, 'role') })); const next = await api<V2TaskDetailResponse>(`/api/v2/tasks/${encodeURIComponent(task.id)}`); setDetail(next); form.reset() }
    catch (error) { setError(message(error)) } finally { setBusy(false) }
  }
  async function removeMember(userId: string) {
    if (!task || !window.confirm('确认移除该任务成员？')) return
    setBusy(true); setError('')
    try { await api(`/api/v2/tasks/${encodeURIComponent(task.id)}/members/${encodeURIComponent(userId)}`, { method: 'DELETE' }); setDetail(await api<V2TaskDetailResponse>(`/api/v2/tasks/${encodeURIComponent(task.id)}`)); onChanged() }
    catch (error) { setError(message(error)) } finally { setBusy(false) }
  }
  return <Dialog title={creating ? (task ? `新建子任务：${task.title}` : '新建任务') : `任务：${task?.title ?? ''}`} onClose={onClose} busy={busy}>
    <Feedback error={error} />
    {creating ? <form className="stack" onSubmit={create}><label>标题<input name="title" required maxLength={120} autoFocus /></label><label>描述<textarea name="description" rows={4} maxLength={2000} /></label><button className="button primary">创建任务</button></form>
      : detail && <div className="stack"><form className="stack" onSubmit={update}><label>标题<input name="title" defaultValue={detail.task.title} required /></label><label>描述<textarea name="description" defaultValue={detail.task.description ?? ''} rows={4} /></label>{detail.capabilities.canEdit && <button className="button primary">保存任务</button>}</form>
        <section className="task-members"><h3>任务成员</h3>{detail.members.map(member => <p key={member.userId} className="task-member-row"><span>{member.user.displayName} <span className="tag">{member.role === 'admin' ? '管理员' : '成员'}</span></span>{detail.capabilities.canManageMembers && <button className="button danger" type="button" disabled={busy} onClick={() => removeMember(member.userId)}>移除</button>}</p>)}
          {detail.capabilities.canManageMembers && <form className="stack" onSubmit={member}><label>成员<select name="userId" required defaultValue=""><option value="" disabled>选择用户</option>{directory.map(person => <option key={person.id} value={person.id}>{person.displayName} (@{person.username})</option>)}</select></label><label>角色<select name="role" defaultValue="member"><option value="member">成员</option><option value="admin">管理员</option></select></label><button className="button">添加或更新成员</button></form>}</section>
        {detail.capabilities.canCreateChild && <button className="button" type="button" onClick={() => setCreating(true)}>新建子任务</button>}
        {!!detail.children.length && <section className="task-children"><h3>子任务</h3>{detail.children.map(child => <button className="task-child-link" type="button" key={child.id} onClick={() => onOpenTask?.(child)}>{child.title}<span className="tag">{child.effectiveRole === 'admin' ? '管理员' : '成员'}</span></button>)}</section>}
        {detail.capabilities.canManageMembers && <AuditSection title="任务审计记录" endpoint={`/api/v2/tasks/${encodeURIComponent(detail.task.id)}/audit`} />}
      </div>}
  </Dialog>
}
