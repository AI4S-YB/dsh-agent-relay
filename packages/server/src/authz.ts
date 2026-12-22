import type { RelayDatabase } from './database.js'
import { ApiError, notFound } from './http.js'

export const MAX_TASK_DEPTH = 64
export const MAX_VISIBLE_TASKS = 500
export const MAX_TASK_DETAIL_THREADS = 200

export type TaskRole = 'admin' | 'member'

export type ThreadCapabilities = {
  canView: boolean
  canReply: boolean
  canAppendHandoff: boolean
  canUpload: boolean
  canReplaceFile: boolean
  canManageMembers: boolean
  canManageMounts: boolean
  canEditTitle: boolean
  canChangeStatus: boolean
  canTransferOwner: boolean
  canChangeMode: boolean
}

export type ThreadAuthzContext = {
  threadId: string
  status: 'open' | 'resolved' | 'archived'
  discussionMode: 'open' | 'private'
  isDirectMember: boolean
  isOwner: boolean
  hasVisibleMount: boolean
  isAllMountsAdmin: boolean
  mountTaskIds: string[]
  capabilities: ThreadCapabilities
}

type Ancestor = { id: string; depth: number }
type TaskPathItem = { id: string; parentTaskId: string | null; title: string }

type ThreadRow = {
  threadId: string
  status: ThreadAuthzContext['status']
  discussionMode: ThreadAuthzContext['discussionMode']
}

type MountRow = { taskId: string; attachedAt: string }

export function ancestorsOf(db: RelayDatabase, taskId: string): Ancestor[] {
  return db.prepare<[string], Ancestor>(`
    WITH RECURSIVE anc(id, depth, path) AS (
      SELECT id, 0, ',' || id || ',' FROM tasks WHERE id = ?
      UNION ALL
      SELECT t.parent_task_id, anc.depth + 1, anc.path || t.parent_task_id || ','
      FROM tasks t JOIN anc ON t.id = anc.id
      WHERE t.parent_task_id IS NOT NULL
        AND anc.depth < ${MAX_TASK_DEPTH}
        AND instr(anc.path, ',' || t.parent_task_id || ',') = 0
    )
    SELECT id, depth FROM anc ORDER BY depth ASC
  `).all(taskId)
}

export function subtreeTaskIds(db: RelayDatabase, rootTaskId: string): string[] {
  const rows = db.prepare<[string], { id: string }>(`
    WITH RECURSIVE subtree(id, depth, path) AS (
      SELECT id, 0, ',' || id || ',' FROM tasks WHERE id = ?
      UNION ALL
      SELECT t.id, subtree.depth + 1, subtree.path || t.id || ','
      FROM tasks t JOIN subtree ON t.parent_task_id = subtree.id
      WHERE subtree.depth < ${MAX_TASK_DEPTH}
        AND instr(subtree.path, ',' || t.id || ',') = 0
    )
    SELECT DISTINCT id FROM subtree
  `).all(rootTaskId)
  return rows.map(row => row.id)
}

export function visibleTaskIds(db: RelayDatabase, userId: string): Set<string> {
  const rows = db.prepare<[string], { id: string }>(`
    WITH RECURSIVE vis(id, depth, path) AS (
      SELECT tm.task_id, 0, ',' || tm.task_id || ','
      FROM task_members tm WHERE tm.user_id = ?
      UNION ALL
      SELECT t.id, vis.depth + 1, vis.path || t.id || ','
      FROM tasks t JOIN vis ON t.parent_task_id = vis.id
      WHERE vis.depth < ${MAX_TASK_DEPTH}
        AND instr(vis.path, ',' || t.id || ',') = 0
    )
    SELECT DISTINCT id FROM vis
  `).all(userId)
  return new Set(rows.map(row => row.id))
}

export function canViewTask(db: RelayDatabase, userId: string, taskId: string): boolean {
  return visibleTaskIds(db, userId).has(taskId)
}

export function effectiveTaskRole(db: RelayDatabase, userId: string, taskId: string): TaskRole | null {
  const ids = ancestorsOf(db, taskId).map(row => row.id)
  if (ids.length === 0) return null
  const roles = ids.flatMap(id => db.prepare<[string, string], { role: TaskRole }>(`
    SELECT role FROM task_members WHERE task_id = ? AND user_id = ?
  `).all(id, userId).map(row => row.role))
  if (roles.includes('admin')) return 'admin'
  if (roles.includes('member')) return 'member'
  return null
}

export function taskDepth(db: RelayDatabase, taskId: string): number {
  const ancestors = ancestorsOf(db, taskId)
  return ancestors.length === 0 ? 0 : ancestors[ancestors.length - 1].depth
}

export function checkAntichain(db: RelayDatabase, proposedTaskIds: readonly string[]): void {
  const taskIds = [...new Set(proposedTaskIds)]
  if (taskIds.length === 0) {
    throw new ApiError(409, 'last_thread_mount', 'A thread must have at least one task mount')
  }
  for (const a of taskIds) {
    for (const b of taskIds) {
      if (a === b) continue
      if (ancestorsOf(db, b).some(ancestor => ancestor.id === a)) {
        throw new ApiError(409, 'task_mount_antichain_conflict', 'Task mounts must form an antichain', { taskIds: [a, b] })
      }
    }
  }
}

export function authorizeThread(db: RelayDatabase, userId: string, threadId: string): ThreadAuthzContext | null {
  const thread = db.prepare<[string], ThreadRow>(`
    SELECT id AS threadId, status, discussion_mode AS discussionMode
    FROM threads WHERE id = ?
  `).get(threadId)
  if (!thread) return null
  const membership = db.prepare<[string, string], { role: 'owner' | 'member' }>(`
    SELECT role FROM thread_members WHERE thread_id = ? AND user_id = ?
  `).get(threadId, userId)
  const mounts = db.prepare<[string], MountRow>(`
    SELECT task_id AS taskId, attached_at AS attachedAt
    FROM thread_tasks WHERE thread_id = ? ORDER BY attached_at, task_id
  `).all(threadId)
  const mountTaskIds = mounts.map(mount => mount.taskId)
  const hasVisibleMount = mountTaskIds.some(taskId => canViewTask(db, userId, taskId))
  const isDirectMember = membership !== undefined
  const isOwner = membership?.role === 'owner'
  const canView = isDirectMember || hasVisibleMount
  if (!canView) return null
  const isAllMountsAdmin = mountTaskIds.length > 0 && mountTaskIds.every(taskId => effectiveTaskRole(db, userId, taskId) === 'admin')
  const isArchived = thread.status === 'archived'
  const capabilities: ThreadCapabilities = {
    canView,
    canReply: !isArchived && isDirectMember,
    canAppendHandoff: !isArchived && isDirectMember,
    canUpload: !isArchived && isDirectMember,
    canReplaceFile: !isArchived && isDirectMember,
    canManageMembers: !isArchived && (isOwner || isAllMountsAdmin),
    canManageMounts: !isArchived && isAllMountsAdmin,
    canEditTitle: !isArchived && (isOwner || isAllMountsAdmin),
    canChangeStatus: isOwner || isAllMountsAdmin,
    canTransferOwner: !isArchived && isOwner,
    canChangeMode: false,
  }
  return {
    threadId,
    status: thread.status,
    discussionMode: thread.discussionMode,
    isDirectMember,
    isOwner,
    hasVisibleMount,
    isAllMountsAdmin,
    mountTaskIds,
    capabilities,
  }
}

export function requireThreadAuthz(db: RelayDatabase, userId: string, threadId: string): ThreadAuthzContext {
  const result = authorizeThread(db, userId, threadId)
  if (!result) throw notFound()
  return result
}

export function redactThreadTasks(db: RelayDatabase, userId: string, threadId: string): {
  tasks: Array<{ taskId: string; title: string; path: TaskPathItem[]; attachedAt: string }>
  hasHiddenTasks: boolean
} {
  const mounts = db.prepare<[string], MountRow>(`
    SELECT task_id AS taskId, attached_at AS attachedAt
    FROM thread_tasks WHERE thread_id = ? ORDER BY attached_at, task_id
  `).all(threadId)
  const visible = visibleTaskIds(db, userId)
  let hasHiddenTasks = false
  const tasks: Array<{ taskId: string; title: string; path: TaskPathItem[]; attachedAt: string }> = []
  for (const mount of mounts) {
    if (!visible.has(mount.taskId)) {
      hasHiddenTasks = true
      continue
    }
    const ancestors = ancestorsOf(db, mount.taskId)
    const path: TaskPathItem[] = []
    for (const ancestor of [...ancestors].reverse()) {
      if (!visible.has(ancestor.id)) {
        hasHiddenTasks = true
        continue
      }
      const task = db.prepare<[string], TaskPathItem>(`
        SELECT id, parent_task_id AS parentTaskId, title FROM tasks WHERE id = ?
      `).get(ancestor.id)
      if (task) path.push(task)
    }
    const mountTask = path.find(task => task.id === mount.taskId)
    if (!mountTask) {
      hasHiddenTasks = true
      continue
    }
    tasks.push({ taskId: mount.taskId, title: mountTask.title, path, attachedAt: mount.attachedAt })
  }
  return { tasks, hasHiddenTasks: hasHiddenTasks || tasks.length === 0 }
}
