import { useEffect, useState } from 'react'
import type { AuditActionV2, V2AuditEvent, V2AuditEventsResponse } from '@local/agent-relay-shared'
import { api, message } from './api.js'
import { Feedback, Time } from './ui.js'

const actionLabels: Record<AuditActionV2, string> = {
  'request.responded': '回复结单', 'request.withdrawn': '撤回请求',
  'user.created': '创建账号',
  'user.updated': '更新账号',
  'user.disabled': '停用账号',
  'user.enabled': '启用账号',
  'user.role_changed': '变更账号角色',
  'user.password_changed': '修改密码',
  'user.password_reset': '重置密码',
  'task.created': '创建任务',
  'task.updated': '更新任务',
  'task.member_upserted': '更新任务成员',
  'task.member_removed': '移除任务成员',
  'thread.created': '创建议题',
  'thread.updated': '更新议题',
  'thread.mode_changed': '切换讨论模式',
  'thread.member_added': '添加议题成员',
  'thread.member_auto_joined': '任务成员可参与自动加入',
  'thread.member_removed': '移除议题成员',
  'thread.owner_transferred': '转让议题 Owner',
  'thread.task_attached': '新增任务挂载',
  'thread.task_detached': '移除任务挂载',
  'thread.task_moved': '移动任务挂载',
}

function metadataSummary(metadata: Record<string, unknown>): string[] {
  return Object.entries(metadata).flatMap(([key, value]) => {
    if (/password|secret|token|credential|phone|email|hash/i.test(key)) return []
    const safeValue = (key === 'taskId' || key === 'fromTaskId' || key === 'toTaskId') && value === '[hidden]'
      ? '受保护任务'
      : typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? String(value) : null
    return safeValue === null ? [] : [`${key}：${safeValue}`]
  })
}

function AuditRow({ event }: { event: V2AuditEvent }) {
  const summary = metadataSummary(event.metadata)
  return <li className="audit-row">
    <div className="audit-row-head"><strong>{actionLabels[event.action]}</strong><Time value={event.createdAt} /></div>
    <div className="audit-actor">{event.actor.displayName}</div>
    {!!summary.length && <p className="audit-meta">{summary.join(' · ')}</p>}
  </li>
}

export function AuditSection({ title, endpoint }: { title: string; endpoint: string }) {
  const [loaded, setLoaded] = useState(false)
  const [items, setItems] = useState<V2AuditEvent[]>()
  const [cursor, setCursor] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    setLoaded(false)
    setItems(undefined)
    setCursor(null)
    setError('')
  }, [endpoint])
  async function load(nextCursor?: string) {
    setBusy(true)
    setError('')
    try {
      const query = new URLSearchParams({ limit: '50' })
      if (nextCursor) query.set('cursor', nextCursor)
      const result = await api<V2AuditEventsResponse>(`${endpoint}?${query}`)
      setItems(current => nextCursor ? [...(current ?? []), ...result.items] : result.items)
      setCursor(result.nextCursor)
    } catch (error) {
      setError(message(error))
    } finally {
      setBusy(false)
    }
  }
  return <details className="audit-section" onToggle={event => {
    if (event.currentTarget.open && !loaded) {
      setLoaded(true)
      void load()
    }
  }}>
    <summary>{title}</summary>
    <div className="audit-content">
      <Feedback error={error} />
      {!items && !error && <p className="muted" role="status">正在加载审计记录…</p>}
      {items && !items.length && <p className="muted">暂无审计记录。</p>}
      {!!items?.length && <ol className="audit-list">{items.map(event => <AuditRow key={event.id} event={event} />)}</ol>}
      {cursor && <button className="button" type="button" disabled={busy} onClick={() => void load(cursor)}>加载更多</button>}
    </div>
  </details>
}

export { actionLabels }
