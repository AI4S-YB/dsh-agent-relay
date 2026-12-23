import { randomUUID } from 'node:crypto'
import type {
  CreateTask, ListAuditQuery, UpdateTask, UpsertTaskMember, User, V2TaskCapabilities, V2TaskDetailResponse, V2TaskMember, V2TaskSummary,
} from '@local/agent-relay-shared'
import { MAX_TASK_DEPTH, MAX_TASK_DETAIL_THREADS, MAX_VISIBLE_TASKS, ancestorsOf, canViewTask, effectiveTaskRole, taskDepth, visibleTaskIds } from './authz.js'
import type { RelayDatabase } from './database.js'
import { audit, queryAuditEvents } from './audit.js'
import { ApiError, invalid, notFound, forbidden } from './http.js'

function directoryUser(db: RelayDatabase, id: string): User | undefined {
  return db.prepare<[string], User>(`SELECT id, username, display_name AS displayName, email, created_at AS createdAt
    FROM users WHERE id = ?`).get(id)
}

function summary(db: RelayDatabase, userId: string, taskId: string, visible = visibleTaskIds(db, userId)): V2TaskSummary {
  const row = db.prepare<[string, string], {
    id: string; parentTaskId: string | null; title: string; description: string | null; createdBy: string; createdAt: string; updatedAt: string; localRole: 'admin' | 'member' | null; memberCount: number; threadCount: number
  }>(`
    SELECT t.id, t.parent_task_id AS parentTaskId, t.title, t.description, t.created_by AS createdBy,
      t.created_at AS createdAt, t.updated_at AS updatedAt,
      (SELECT role FROM task_members WHERE task_id = t.id AND user_id = ?) AS localRole,
      (SELECT count(*) FROM task_members WHERE task_id = t.id) AS memberCount,
      (SELECT count(*) FROM thread_tasks WHERE task_id = t.id) AS threadCount
    FROM tasks t WHERE t.id = ?
  `).get(userId, taskId)
  if (!row) throw notFound()
  const role = effectiveTaskRole(db, userId, taskId)
  if (!role) throw notFound()
  return { ...row, parentTaskId: row.parentTaskId !== null && !visible.has(row.parentTaskId) ? null : row.parentTaskId, effectiveRole: role }
}

export function listTasks(db: RelayDatabase, userId: string): { tasks: V2TaskSummary[]; truncated: boolean } {
  const visible = visibleTaskIds(db, userId)
  const ids = [...visible]
  const rows = db.prepare<string[], { id: string }>(`SELECT id FROM tasks WHERE id IN (${ids.length ? ids.map(() => '?').join(',') : "''"}) ORDER BY updated_at DESC, id`).all(...ids)
  const truncated = rows.length > MAX_VISIBLE_TASKS
  return { tasks: rows.slice(0, MAX_VISIBLE_TASKS).map(row => summary(db, userId, row.id, visible)), truncated }
}


export function createTask(db: RelayDatabase, actorId: string, input: CreateTask): V2TaskSummary {
  const parentTaskId = input.parentTaskId ?? null
  if (parentTaskId !== null) {
    if (!canViewTask(db, actorId, parentTaskId)) throw notFound()
    if (effectiveTaskRole(db, actorId, parentTaskId) !== 'admin') throw forbidden('Task admin role required')
    if (taskDepth(db, parentTaskId) + 1 >= MAX_TASK_DEPTH) throw invalid('Task depth exceeds limit')
  }
  const id = `tsk_${randomUUID()}`
  const at = new Date().toISOString()
  db.prepare(`INSERT INTO tasks (id, parent_task_id, title, description, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, parentTaskId, input.title, input.description ?? null, actorId, at, at)
  db.prepare(`INSERT INTO task_members (task_id, user_id, role, joined_at) VALUES (?, ?, 'admin', ?)`)
    .run(id, actorId, at)
  audit(db, { actorId, action: 'task.created', objectType: 'task', objectId: id, metadata: { parentTaskId } })
  return summary(db, actorId, id, visibleTaskIds(db, actorId))
}

export function updateTask(db: RelayDatabase, actorId: string, taskId: string, input: UpdateTask): V2TaskSummary {
  if (!canViewTask(db, actorId, taskId)) throw notFound()
  if (effectiveTaskRole(db, actorId, taskId) !== 'admin') throw forbidden('Task admin role required')
  const at = new Date().toISOString()
  db.prepare('UPDATE tasks SET title = COALESCE(?, title), description = CASE WHEN ? IS NULL THEN description ELSE ? END, updated_at = ? WHERE id = ?')
    .run(input.title ?? null, input.description === undefined ? null : 1, input.description ?? null, at, taskId)
  if (input.description === null) db.prepare('UPDATE tasks SET description = NULL WHERE id = ?').run(taskId)
  audit(db, { actorId, action: 'task.updated', objectType: 'task', objectId: taskId, metadata: { titleUpdated: input.title !== undefined, descriptionUpdated: input.description !== undefined } })
  return summary(db, actorId, taskId, visibleTaskIds(db, actorId))
}

function members(db: RelayDatabase, taskId: string): V2TaskMember[] {
  return db.prepare<[string], Omit<V2TaskMember, 'user'> & { userId: string }>(`
    SELECT tm.task_id AS taskId, tm.user_id AS userId, tm.role, tm.joined_at AS joinedAt
    FROM task_members tm WHERE tm.task_id = ? ORDER BY tm.role DESC, tm.joined_at, tm.user_id
  `).all(taskId).map(row => ({ ...row, user: directoryUser(db, row.userId)! }))
}

export function taskMembers(db: RelayDatabase, actorId: string, taskId: string): V2TaskMember[] {
  if (!canViewTask(db, actorId, taskId)) throw notFound()
  return members(db, taskId)
}

export function upsertMember(db: RelayDatabase, actorId: string, taskId: string, input: UpsertTaskMember): V2TaskMember[] {
  if (!canViewTask(db, actorId, taskId)) throw notFound()
  if (effectiveTaskRole(db, actorId, taskId) !== 'admin') throw forbidden('Task admin role required')
  const target = db.prepare<[string], { disabledAt: string | null }>('SELECT disabled_at AS disabledAt FROM users WHERE id = ?').get(input.userId)
  if (!target || target.disabledAt !== null) throw invalid('Target user is unavailable')
  const existing = db.prepare<[string, string], { role: 'admin' | 'member' }>('SELECT role FROM task_members WHERE task_id = ? AND user_id = ?').get(taskId, input.userId)
  if (existing?.role === 'admin' && input.role === 'member' && db.prepare<[string, string], { count: number }>(
    "SELECT count(*) AS count FROM task_members WHERE task_id = ? AND role = 'admin' AND user_id <> ?",
  ).get(taskId, input.userId)!.count === 0) throw new ApiError(409, 'last_task_admin', 'A task must retain one local admin')
  const at = new Date().toISOString()
  db.prepare(`INSERT INTO task_members (task_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(task_id, user_id) DO UPDATE SET role = excluded.role`).run(taskId, input.userId, input.role, at)
  audit(db, { actorId, action: 'task.member_upserted', objectType: 'task', objectId: taskId, metadata: { userId: input.userId, role: input.role } })
  return members(db, taskId)
}

export function removeMember(db: RelayDatabase, actorId: string, taskId: string, targetUserId: string): V2TaskMember[] {
  if (!canViewTask(db, actorId, taskId)) throw notFound()
  if (effectiveTaskRole(db, actorId, taskId) !== 'admin') throw forbidden('Task admin role required')
  const existing = db.prepare<[string, string], { role: 'admin' | 'member' }>('SELECT role FROM task_members WHERE task_id = ? AND user_id = ?').get(taskId, targetUserId)
  if (!existing) throw notFound()
  if (existing.role === 'admin' && db.prepare<[string, string], { count: number }>(
    "SELECT count(*) AS count FROM task_members WHERE task_id = ? AND role = 'admin' AND user_id <> ?",
  ).get(taskId, targetUserId)!.count === 0) throw new ApiError(409, 'last_task_admin', 'A task must retain one local admin')
  db.prepare('DELETE FROM task_members WHERE task_id = ? AND user_id = ?').run(taskId, targetUserId)
  audit(db, { actorId, action: 'task.member_removed', objectType: 'task', objectId: taskId, metadata: { userId: targetUserId } })
  return members(db, taskId)
}

export function taskAudit(db: RelayDatabase, actorId: string, taskId: string, query: ListAuditQuery) {
  if (!canViewTask(db, actorId, taskId)) throw notFound()
  if (effectiveTaskRole(db, actorId, taskId) !== 'admin') throw forbidden('Task admin role required')
  return queryAuditEvents(db, {
    objectType: 'task', objectId: taskId, action: query.action, limit: query.limit, cursor: query.cursor,
  })
}

export function taskDetail(db: RelayDatabase, actorId: string, taskId: string, threadList: (taskId: string, limit: number) => { threads: unknown[]; truncated: boolean }): V2TaskDetailResponse {
  const visible = visibleTaskIds(db, actorId)
  if (!visible.has(taskId)) throw notFound()
  const task = summary(db, actorId, taskId, visible)
  const ancestors = [...ancestorsOf(db, taskId)].filter(row => row.depth > 0).reverse().filter(row => visible.has(row.id)).map(row => {
    const ref = db.prepare<[string], { id: string; parentTaskId: string | null; title: string }>('SELECT id, parent_task_id AS parentTaskId, title FROM tasks WHERE id = ?').get(row.id)
    return ref ? { ...ref, parentTaskId: ref.parentTaskId !== null && !visible.has(ref.parentTaskId) ? null : ref.parentTaskId } : ref!
  })
  const children = db.prepare<[string], { id: string }>('SELECT id FROM tasks WHERE parent_task_id = ? ORDER BY updated_at DESC, id').all(taskId)
    .filter(row => visible.has(row.id)).map(row => summary(db, actorId, row.id, visible))
  const listed = threadList(taskId, MAX_TASK_DETAIL_THREADS)
  const role = effectiveTaskRole(db, actorId, taskId)
  const capabilities: V2TaskCapabilities = {
    canCreateChild: role === 'admin', canEdit: role === 'admin', canManageMembers: role === 'admin', canCreateThread: role !== null,
  }
  return { task, ancestors, children, members: members(db, taskId), threads: listed.threads as V2TaskDetailResponse['threads'], threadsTruncated: listed.truncated, capabilities }
}
