import { useEffect, useMemo, useState } from 'react'
import type { FormEvent } from 'react'
import type { V2MeUser, V2TaskDetailResponse, V2TaskSummary, V2TasksListResponse } from '@local/agent-relay-shared'
import { api, json, message, requestKey } from './api.js'
import { field } from './packet.js'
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
  const ordered = [...tasks].sort((a, b) => taskDepth(a, byId) - taskDepth(b, byId) || a.title.localeCompare(b.title, 'zh'))
  return <section className="task-panel" aria-labelledby="task-panel-title"><div className="task-panel-head"><h3 id="task-panel-title">任务</h3><div className="form-actions"><button className="button" type="button" onClick={onCreate}>新建任务</button>{selected && <button className="button" type="button" onClick={() => { const task = byId.get(selected); if (task) onManage(task) }}>管理任务</button>}</div></div>
    <button className={`task-choice${selected === null ? ' selected' : ''}`} type="button" onClick={() => onSelect(null)}>全部议题</button>
    {ordered.map(task => <button key={task.id} className={`task-choice${selected === task.id ? ' selected' : ''}`} style={{ paddingLeft: `${.75 + taskDepth(task, byId) * 1.1}rem` }} type="button" onClick={() => onSelect(task.id)} title={task.description ?? undefined}>{task.title}<small>{task.effectiveRole === 'admin' ? '管理员' : '成员'}</small></button>)}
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

export function TaskDialog({ task, user, onClose, onChanged }: { task?: V2TaskSummary; user: V2MeUser; onClose: () => void; onChanged: () => void }) {
  const [detail, setDetail] = useState<V2TaskDetailResponse>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [creating, setCreating] = useState(!task)
  useEffect(() => {
    if (!task) return
    const controller = new AbortController()
    api<V2TaskDetailResponse>(`/api/v2/tasks/${encodeURIComponent(task.id)}`, { signal: controller.signal }).then(setDetail)
      .catch(error => { if (!controller.signal.aborted) setError(message(error)) })
    return () => controller.abort()
  }, [task])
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
    event.preventDefault(); if (!task) return; const data = new FormData(event.currentTarget); setBusy(true); setError('')
    try { await api(`/api/v2/tasks/${encodeURIComponent(task.id)}/members`, json('POST', { userId: field(data, 'userId').trim(), role: field(data, 'role') })); const next = await api<V2TaskDetailResponse>(`/api/v2/tasks/${encodeURIComponent(task.id)}`); setDetail(next); event.currentTarget.reset() }
    catch (error) { setError(message(error)) } finally { setBusy(false) }
  }
  return <Dialog title={creating ? (task ? `新建子任务：${task.title}` : '新建任务') : `任务：${task?.title ?? ''}`} onClose={onClose} busy={busy}>
    <Feedback error={error} />
    {creating ? <form className="stack" onSubmit={create}><label>标题<input name="title" required maxLength={120} autoFocus /></label><label>描述<textarea name="description" rows={4} maxLength={2000} /></label><button className="button primary">创建任务</button></form>
      : detail && <div className="stack"><form className="stack" onSubmit={update}><label>标题<input name="title" defaultValue={detail.task.title} required /></label><label>描述<textarea name="description" defaultValue={detail.task.description ?? ''} rows={4} /></label>{detail.capabilities.canEdit && <button className="button primary">保存任务</button>}</form>
        <section className="task-members"><h3>任务成员</h3>{detail.members.map(member => <p key={member.userId}>{member.user.displayName} <span className="tag">{member.role === 'admin' ? '管理员' : '成员'}</span></p>)}
          {detail.capabilities.canManageMembers && <form className="stack" onSubmit={member}><label>用户 ID<input name="userId" required placeholder="输入用户 ID" /></label><label>角色<select name="role" defaultValue="member"><option value="member">成员</option><option value="admin">管理员</option></select></label><button className="button">添加或更新成员</button></form>}</section>
        {detail.capabilities.canCreateChild && <button className="button" type="button" onClick={() => setCreating(true)}>新建子任务</button>}
      </div>}
  </Dialog>
}
