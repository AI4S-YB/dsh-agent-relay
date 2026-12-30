import { applyRequests } from './inbox.js'
import { checkAppend, readDraft } from './drafts.js'
import { randomUUID } from 'node:crypto'
import { emptyThreadLiveState, reduceThreadLiveState } from '@local/agent-relay-shared'
import type {
  ListThreadFilesQuery, NodeAttachmentInput, ThreadFilesResponse, VaultFile, VersionConflictTip,
  AppendNodeRequest, AppendNodeV2, CreateThreadRequest, CreateThreadV2, HandoffPacketV1, NodeFile, NodeKind, NodeSummary,
  SyncSummary, SyncThread, Thread, ThreadLiveState, ThreadMember, ThreadNode, ThreadStatus, UpdateThreadRequest, UpdateThreadV2, User,
  V2Thread, V2ThreadTaskMount, V2ThreadCapabilities,
} from '@local/agent-relay-shared'
import type { RelayDatabase } from './database.js'
import type { Config } from './config.js'
import type { StorageDriver } from './storage.js'
import { ApiError, forbidden, invalid, notFound } from './http.js'
import { audit } from './audit.js'
import { activeAudienceUserIds, authorizeThread, canViewTask, checkAntichain, effectiveTaskRole, requireThreadAuthz, redactThreadTasks, subtreeTaskIds, threadTaskViewers } from './authz.js'

const fileColumns = `id, thread_id AS threadId, node_id AS nodeId, filename, mime_type AS mimeType,
  sha256, size_bytes AS sizeBytes, uploaded_by AS uploadedBy, created_at AS createdAt`
const personJson = `json_object('id', u.id, 'username', u.username, 'displayName', u.display_name,
  'email', u.email, 'createdAt', u.created_at)`

type NodePreviewRow = {
  latestSeq: number
  latestKind: NodeKind | null
  latestAuthorId: string | null
  latestAuthorDisplayName: string | null
  latestBodyText: string | null
  latestConclusion: string | null
  latestNodeCreatedAt: string | null
}
type ThreadRow = NodePreviewRow & Pick<Thread, 'id' | 'title' | 'createdBy' | 'status' | 'createdAt' | 'updatedAt' | 'lastReadSeq' | 'unreadCount'> & {
  liveStateJson: string
  hasUnreadMention: number
}
type BaseNode = Pick<ThreadNode, 'id' | 'threadId' | 'seq' | 'authorId' | 'replyToSeq' | 'bodyText' | 'createdAt'>
type NodeRow = BaseNode & { kind: NodeKind; authorJson: string; mentionsJson: string; packetJson: string | null }
type VaultRow = Omit<VaultFile, 'author' | 'agentEligible' | 'meta'> & { authorJson: string; metaJson: string | null }
const expired = (fileId?: string) => new ApiError(410, 'stage_expired',
  'Uploaded file stage expired; upload again with a new Idempotency-Key', fileId ? { fileId } : undefined)
const invalidAttachment = (message: string) => new ApiError(400, 'invalid', message)
const claimConflict = () => new ApiError(409, 'file_claim_conflict', 'File is not an available upload for this user and thread')
const archived = () => new ApiError(409, 'thread_archived', 'Thread is archived')
type FileRow = NodeFile & { storageKey: string }

function latestNode(row: NodePreviewRow): NodeSummary | null {
  if (row.latestKind === null || row.latestAuthorId === null || row.latestAuthorDisplayName === null || row.latestNodeCreatedAt === null) return null
  const text = row.latestConclusion ?? row.latestBodyText ?? ''
  const preview = Array.from(text.trim().replace(/\s+/gu, ' ')).slice(0, 160).join('')
  return {
    seq: row.latestSeq, kind: row.latestKind, authorId: row.latestAuthorId,
    authorDisplayName: row.latestAuthorDisplayName, preview, createdAt: row.latestNodeCreatedAt,
  }
}

function unread(row: ThreadRow) {
  return {
    latestSeq: row.latestSeq, lastReadSeq: row.lastReadSeq, unreadCount: row.unreadCount,
    hasUnreadMention: row.hasUnreadMention === 1,
  }
}

export class RelayStore {
  constructor(private readonly db: RelayDatabase, private readonly config: Config) {}

  private threadRows(userId: string, filter: { id?: string; status?: ThreadStatus } = {}): ThreadRow[] {
    const conditions = ['m.user_id = ?']
    const params = [userId]
    if (filter.id !== undefined) {
      conditions.push('t.id = ?')
      params.push(filter.id)
    }
    if (filter.status !== undefined) {
      conditions.push('t.status = ?')
      params.push(filter.status)
    }
    return this.db.prepare<string[], ThreadRow>(`
      SELECT t.id, t.title, t.created_by AS createdBy, t.status, t.latest_seq AS latestSeq,
        t.live_state_json AS liveStateJson, t.created_at AS createdAt, t.updated_at AS updatedAt,
        COALESCE(rs.last_read_seq, m.last_read_seq, 0) AS lastReadSeq,
        n.kind AS latestKind, n.author_id AS latestAuthorId, u.display_name AS latestAuthorDisplayName, n.body_text AS latestBodyText,
        json_extract(n.packet_json, '$.conclusion') AS latestConclusion, n.created_at AS latestNodeCreatedAt,
        (SELECT COUNT(*) FROM thread_nodes AS pending WHERE pending.thread_id = t.id
          AND pending.seq > COALESCE(rs.last_read_seq, m.last_read_seq, 0) AND pending.author_id <> m.user_id) AS unreadCount,
        EXISTS (SELECT 1 FROM thread_nodes AS pending, json_each(pending.mentions_json) AS mention
          WHERE pending.thread_id = t.id AND pending.seq > COALESCE(rs.last_read_seq, m.last_read_seq, 0)
            AND pending.author_id <> m.user_id AND mention.value = m.user_id) AS hasUnreadMention
      FROM thread_members AS m JOIN threads AS t ON t.id = m.thread_id
      LEFT JOIN thread_read_state rs ON rs.thread_id = t.id AND rs.user_id = m.user_id
      LEFT JOIN thread_nodes AS n ON n.thread_id = t.id AND n.seq = t.latest_seq
      LEFT JOIN users AS u ON u.id = n.author_id
      WHERE ${conditions.join(' AND ')} ORDER BY t.updated_at DESC, t.id
    `).all(...params)
  }

  private threadDto(row: ThreadRow): Thread {
    return {
      id: row.id, title: row.title, createdBy: row.createdBy, status: row.status,
      createdAt: row.createdAt, updatedAt: row.updatedAt, ...unread(row),
      latestNodeSummary: latestNode(row), members: this.members(row.id), liveState: JSON.parse(row.liveStateJson) as ThreadLiveState,
    }
  }

  threads(userId: string, status?: ThreadStatus): Thread[] {
    return this.threadRows(userId, { status }).map(row => this.threadDto(row))
  }

  thread(threadId: string, userId: string): Thread {
    const [row] = this.threadRows(userId, { id: threadId })
    if (!row) throw notFound()
    return this.threadDto(row)
  }

  requireMember(threadId: string, userId: string): void {
    requireThreadAuthz(this.db, userId, threadId)
  }

  requireWritable(threadId: string, userId: string) {
    const authz = requireThreadAuthz(this.db, userId, threadId)
    if (authz.status === 'archived') throw archived()
    if (!authz.capabilities.canReply) throw forbidden('Thread reply capability required')
    const thread = this.db.prepare<[string], { latestSeq: number; liveStateJson: string; status: ThreadStatus }>(`
      SELECT latest_seq AS latestSeq, live_state_json AS liveStateJson, status FROM threads WHERE id = ?
    `).get(threadId)
    if (!thread) throw notFound()
    if (thread.status === 'archived') throw archived()
    return thread
  }

  members(threadId: string): ThreadMember[] {
    return this.db.prepare<[string], Omit<ThreadMember, 'user'> & { userJson: string }>(`
      SELECT m.thread_id AS threadId, m.user_id AS userId, m.role,
        COALESCE(rs.last_read_seq, m.last_read_seq, 0) AS lastReadSeq,
        m.joined_at AS joinedAt, ${personJson} AS userJson
      FROM thread_members AS m JOIN users AS u ON u.id = m.user_id
      LEFT JOIN thread_read_state rs ON rs.thread_id = m.thread_id AND rs.user_id = m.user_id
      WHERE m.thread_id = ? ORDER BY m.role DESC, m.joined_at, u.username
    `).all(threadId).map(({ userJson, ...member }) => ({ ...member, user: JSON.parse(userJson) as User }))
  }

  // Creation, membership changes, and appends run within the caller's immediate transaction.
  createThread(userId: string, input: CreateThreadRequest): Thread {
    const id = `thr_${randomUUID()}`
    const at = new Date().toISOString()
    const taskId = input.taskId ?? `tsk_legacy_user_${userId}`
    if (input.taskId !== undefined && !canViewTask(this.db, userId, input.taskId)) throw notFound()
    if (input.taskId === undefined) {
      const existing = this.db.prepare<[string], { createdBy: string }>('SELECT created_by AS createdBy FROM tasks WHERE id = ?').get(taskId)
      if (existing && existing.createdBy !== userId) throw new ApiError(409, 'conflict', 'Legacy task owner mismatch')
      if (!existing) {
        this.db.prepare(`INSERT INTO tasks (id, parent_task_id, title, created_by, created_at, updated_at)
          VALUES (?, NULL, ?, ?, ?, ?)`).run(taskId, '个人默认任务', userId, at, at)
      }
      this.db.prepare(`INSERT INTO task_members (task_id, user_id, role, joined_at) VALUES (?, ?, 'admin', ?)
        ON CONFLICT(task_id, user_id) DO UPDATE SET role = 'admin'`).run(taskId, userId, at)
    }
    this.db.prepare(`INSERT INTO threads (id, title, created_by, status, live_state_json, created_at, updated_at)
      VALUES (?, ?, ?, 'open', ?, ?, ?)`)
      .run(id, input.title, userId, JSON.stringify(emptyThreadLiveState()), at, at)
    this.db.prepare("INSERT INTO thread_members (thread_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)")
      .run(id, userId, at)
    this.addMembers(id, userId, input.memberIds ?? [], at)
    this.db.prepare('INSERT INTO thread_tasks (thread_id, task_id, attached_by, attached_at) VALUES (?, ?, ?, ?)').run(id, taskId, userId, at)
    this.db.prepare(`INSERT INTO thread_read_state (thread_id, user_id, last_read_seq, source, first_seen_at, updated_at)
      VALUES (?, ?, 0, 'thread_member', ?, ?)`).run(id, userId, at, at)
    audit(this.db, { actorId: userId, action: 'thread.created', objectType: 'thread', objectId: id, metadata: { taskId } })
    if (input.initialNode) this.appendNode(id, userId, input.initialNode)
    return this.thread(id, userId)
  }

  private v2ThreadRow(threadId: string): {
    id: string; title: string; createdBy: string; status: ThreadStatus; discussionMode: 'open' | 'private'; membershipRevision: number; mountRevision: number; latestSeq: number; liveStateJson: string; createdAt: string; updatedAt: string
  } {
    const row = this.db.prepare<[string], {
      id: string; title: string; createdBy: string; status: ThreadStatus; discussionMode: 'open' | 'private'; membershipRevision: number; mountRevision: number; latestSeq: number; liveStateJson: string; createdAt: string; updatedAt: string
    }>(`SELECT id, title, created_by AS createdBy, status, discussion_mode AS discussionMode,
      membership_revision AS membershipRevision, mount_revision AS mountRevision, latest_seq AS latestSeq,
      live_state_json AS liveStateJson, created_at AS createdAt, updated_at AS updatedAt
      FROM threads WHERE id = ?`).get(threadId)
    if (!row) throw notFound()
    return row
  }

  private v1ThreadFromV2(thread: V2Thread): Thread {
    return {
      id: thread.id, title: thread.title, createdBy: thread.createdBy, status: thread.status,
      latestSeq: thread.latestSeq, lastReadSeq: thread.lastReadSeq, unreadCount: thread.unreadCount,
      hasUnreadMention: thread.hasUnreadMention, latestNodeSummary: thread.latestNodeSummary,
      members: thread.members, liveState: thread.liveState, createdAt: thread.createdAt, updatedAt: thread.updatedAt,
    }
  }

  threadV2(threadId: string, userId: string): V2Thread {
    const authz = requireThreadAuthz(this.db, userId, threadId)
    const row = this.v2ThreadRow(threadId)
    const read = this.db.prepare<[string, string], { lastReadSeq: number }>(
      'SELECT last_read_seq AS lastReadSeq FROM thread_read_state WHERE thread_id = ? AND user_id = ?',
    ).get(threadId, userId)
    const lastReadSeq = read?.lastReadSeq ?? 0
    const latestNodeRow = this.db.prepare<[string], NodePreviewRow>(`SELECT t.latest_seq AS latestSeq,
      n.kind AS latestKind, n.author_id AS latestAuthorId, u.display_name AS latestAuthorDisplayName,
      n.body_text AS latestBodyText, json_extract(n.packet_json, '$.conclusion') AS latestConclusion,
      n.created_at AS latestNodeCreatedAt FROM threads t LEFT JOIN thread_nodes n ON n.thread_id = t.id AND n.seq = t.latest_seq
      LEFT JOIN users u ON u.id = n.author_id WHERE t.id = ?`).get(threadId)!
    const unreadCount = this.db.prepare<[string, number, string], { count: number }>(
      'SELECT count(*) AS count FROM thread_nodes WHERE thread_id = ? AND seq > ? AND author_id <> ?',
    ).get(threadId, lastReadSeq, userId)!.count
    const hasUnreadMention = Boolean(this.db.prepare<[string, number, string, string], { value: number }>(`
      SELECT EXISTS (SELECT 1 FROM thread_nodes n, json_each(n.mentions_json) mention
        WHERE n.thread_id = ? AND n.seq > ? AND n.author_id <> ? AND mention.value = ?) AS value
    `).get(threadId, lastReadSeq, userId, userId)?.value)
    const mounts = redactThreadTasks(this.db, userId, threadId)
    const latest = latestNode(latestNodeRow)
    return {
      id: row.id, title: row.title, createdBy: row.createdBy, status: row.status,
      discussionMode: row.discussionMode, membershipRevision: row.membershipRevision, mountRevision: row.mountRevision,
      latestSeq: row.latestSeq, lastReadSeq, unreadCount, hasUnreadMention, latestNodeSummary: latest,
      members: this.members(threadId), viewers: threadTaskViewers(this.db, threadId), tasks: mounts.tasks, hasHiddenTasks: mounts.hasHiddenTasks,
      capabilities: authz.capabilities as V2ThreadCapabilities, liveState: JSON.parse(row.liveStateJson) as ThreadLiveState,
      createdAt: row.createdAt, updatedAt: row.updatedAt,
    }
  }

  threadsV2(userId: string, status?: ThreadStatus, taskId?: string, includeSubtree = false): V2Thread[] {
    let ids = this.db.prepare<[], { id: string }>('SELECT id FROM threads ORDER BY updated_at DESC, id').all().map(row => row.id)
    if (taskId !== undefined) {
      const allowed = new Set(includeSubtree ? subtreeTaskIds(this.db, taskId) : [taskId])
      if (!canViewTask(this.db, userId, taskId)) throw notFound()
      ids = ids.filter(id => this.db.prepare<[string], { taskId: string }>(
        'SELECT task_id AS taskId FROM thread_tasks WHERE thread_id = ?',
      ).all(id).some(row => allowed.has(row.taskId)))
    }
    return ids.flatMap(id => {
      const authz = authorizeThread(this.db, userId, id)
      if (!authz || status !== undefined && authz.status !== status) return []
      return [this.threadV2(id, userId)]
    })
  }

  threadsForTask(userId: string, taskId: string, limit: number): { threads: V2Thread[]; truncated: boolean } {
    const ids = this.db.prepare<[string], { id: string }>(`SELECT tt.thread_id AS id FROM thread_tasks tt
      JOIN threads t ON t.id = tt.thread_id WHERE tt.task_id = ? ORDER BY t.updated_at DESC, t.id`).all(taskId)
    const visible = ids.flatMap(row => authorizeThread(this.db, userId, row.id) ? [this.threadV2(row.id, userId)] : [])
    return { threads: visible.slice(0, limit), truncated: visible.length > limit }
  }

  createThreadV2(userId: string, input: CreateThreadV2): V2Thread {
    if (!canViewTask(this.db, userId, input.taskId)) throw notFound()
    const id = `thr_${randomUUID()}`
    const at = new Date().toISOString()
    const discussionMode = input.discussionMode ?? 'private'
    this.db.prepare(`INSERT INTO threads (id, title, created_by, status, discussion_mode, live_state_json, created_at, updated_at)
      VALUES (?, ?, ?, 'open', ?, ?, ?, ?)`).run(id, input.title, userId, discussionMode, JSON.stringify(emptyThreadLiveState()), at, at)
    this.db.prepare("INSERT INTO thread_members (thread_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)").run(id, userId, at)
    this.db.prepare(`INSERT INTO thread_read_state (thread_id, user_id, last_read_seq, source, first_seen_at, updated_at)
      VALUES (?, ?, 0, 'thread_member', ?, ?)`).run(id, userId, at, at)
    this.db.prepare('INSERT INTO thread_tasks (thread_id, task_id, attached_by, attached_at) VALUES (?, ?, ?, ?)').run(id, input.taskId, userId, at)
    for (const memberId of new Set(input.memberIds ?? [])) {
      if (memberId === userId) continue
      const target = this.db.prepare<[string], { disabledAt: string | null }>('SELECT disabled_at AS disabledAt FROM users WHERE id = ?').get(memberId)
      if (!target || target.disabledAt !== null) throw invalid('memberIds contains an unknown or disabled user')
      this.db.prepare("INSERT INTO thread_members (thread_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)").run(id, memberId, at)
      this.db.prepare(`INSERT INTO thread_read_state (thread_id, user_id, last_read_seq, source, first_seen_at, updated_at)
        VALUES (?, ?, 0, 'thread_member', ?, ?)`).run(id, memberId, at, at)
    }
    if (input.expectedRecipientIds) {
      const expected = new Set(input.expectedRecipientIds)
      const currentRecipientIds = [...activeAudienceUserIds(this.db, id)].sort()
      if (expected.size !== currentRecipientIds.length || currentRecipientIds.some(id => !expected.has(id))) {
        throw new ApiError(409, 'audience_changed', 'Thread audience changed', {
          reason: 'recipients', currentMembershipRevision: 1, currentMountRevision: 1,
          currentMemberIds: [...new Set([userId, ...input.memberIds ?? []])].sort(), currentRecipientIds,
        })
      }
    }
    audit(this.db, { actorId: userId, action: 'thread.created', objectType: 'thread', objectId: id, metadata: { taskId: input.taskId, discussionMode } })
    if (input.initialNode) this.appendNodeV2(id, userId, input.initialNode)
    return this.threadV2(id, userId)
  }

  updateThreadV2(threadId: string, userId: string, input: UpdateThreadV2): V2Thread {
    return this.db.transaction(() => {
      const authz = requireThreadAuthz(this.db, userId, threadId)
      const current = this.v2ThreadRow(threadId)
      if (input.title !== undefined && !authz.capabilities.canEditTitle) throw forbidden('Thread title edit capability required')
      if (input.discussionMode !== undefined) {
        if (current.status === 'archived' && (!input.status || input.status === 'archived')) throw archived()
        if (!authz.isOwner) throw forbidden('Thread owner role required to change discussion mode')
      }
      if (input.status !== undefined && !authz.capabilities.canChangeStatus) throw forbidden('Thread status capability required')
      if (current.status === 'archived' && (!input.status || input.status === 'archived')) throw archived()
      const titleChanged = input.title !== undefined && input.title !== current.title
      const statusChanged = input.status !== undefined && input.status !== current.status
      const modeChanged = input.discussionMode !== undefined && input.discussionMode !== current.discussionMode
      if (!titleChanged && !statusChanged && !modeChanged) return this.threadV2(threadId, userId)
      const at = new Date().toISOString()
      this.db.prepare(`UPDATE threads SET title = COALESCE(?, title), status = COALESCE(?, status),
        discussion_mode = COALESCE(?, discussion_mode), updated_at = ? WHERE id = ?`)
        .run(input.title ?? null, input.status ?? null, input.discussionMode ?? null, at, threadId)
      if (modeChanged) audit(this.db, { actorId: userId, action: 'thread.mode_changed', objectType: 'thread', objectId: threadId,
        metadata: { from: current.discussionMode, to: input.discussionMode } })
      if (titleChanged || statusChanged) audit(this.db, { actorId: userId, action: 'thread.updated', objectType: 'thread', objectId: threadId,
        metadata: { titleUpdated: titleChanged, statusUpdated: statusChanged } })
      return this.threadV2(threadId, userId)
    }).immediate()
  }

  updateThread(threadId: string, userId: string, input: UpdateThreadRequest): Thread {
    return this.db.transaction(() => {
      const authz = requireThreadAuthz(this.db, userId, threadId)
      if (input.title !== undefined && !authz.capabilities.canEditTitle) throw forbidden('Thread title edit capability required')
      if (input.status !== undefined && !authz.capabilities.canChangeStatus) throw forbidden('Thread status capability required')
      const current = this.v2ThreadRow(threadId)
      if (input.status === current.status && input.title === undefined) return this.v1ThreadFromV2(this.threadV2(threadId, userId))
      if (current.status === 'archived' && (!input.status || input.status === 'archived')) throw archived()
      this.db.prepare('UPDATE threads SET title = COALESCE(?, title), status = COALESCE(?, status), updated_at = ? WHERE id = ?')
        .run(input.title ?? null, input.status ?? null, new Date().toISOString(), threadId)
      audit(this.db, { actorId: userId, action: 'thread.updated', objectType: 'thread', objectId: threadId, metadata: { titleUpdated: input.title !== undefined, statusUpdated: input.status !== undefined } })
      return this.v1ThreadFromV2(this.threadV2(threadId, userId))
    }).immediate()
  }

  addMembers(threadId: string, actor: string, userIds: string[], at = new Date().toISOString(), enforceCapability = true): ThreadMember[] {
    const authz = requireThreadAuthz(this.db, actor, threadId)
    if (authz.status === 'archived') throw archived()
    if (enforceCapability && !authz.capabilities.canManageMembers) throw forbidden('Thread member management capability required')
    const exists = this.db.prepare('SELECT 1 FROM users WHERE id = ? AND disabled_at IS NULL')
    const insert = this.db.prepare(`INSERT INTO thread_members (thread_id, user_id, role, joined_at)
      VALUES (?, ?, 'member', ?) ON CONFLICT(thread_id, user_id) DO NOTHING`)
    let added = 0
    for (const id of new Set(userIds)) {
      if (!exists.get(id)) throw invalid('memberIds contains an unknown or disabled user')
      const changed = insert.run(threadId, id, at)
      if (changed.changes) {
        this.db.prepare(`INSERT OR IGNORE INTO thread_read_state
          (thread_id, user_id, last_read_seq, source, first_seen_at, updated_at) VALUES (?, ?, 0, 'thread_member', ?, ?)`)
          .run(threadId, id, at, at)
        added++
        audit(this.db, { actorId: actor, action: 'thread.member_added', objectType: 'thread', objectId: threadId, metadata: { userId: id } })
      }
    }
    if (added > 0) this.db.prepare('UPDATE threads SET membership_revision = membership_revision + 1, updated_at = ? WHERE id = ?').run(at, threadId)
    return this.members(threadId)
  }

  markRead(threadId: string, userId: string, lastReadSeq: number): number {
    return this.db.transaction(() => {
      const authz = requireThreadAuthz(this.db, userId, threadId)
      const at = new Date().toISOString()
      const latest = this.db.prepare<[string], { latestSeq: number }>('SELECT latest_seq AS latestSeq FROM threads WHERE id = ?').get(threadId)!.latestSeq
      const clamped = Math.min(lastReadSeq, latest)
      const direct = authz.isDirectMember
      const existing = this.db.prepare<[string, string], { lastReadSeq: number }>(
        'SELECT last_read_seq AS lastReadSeq FROM thread_read_state WHERE thread_id = ? AND user_id = ?',
      ).get(threadId, userId)
      this.db.prepare(`INSERT INTO thread_read_state (thread_id, user_id, last_read_seq, source, first_seen_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(thread_id, user_id) DO UPDATE SET last_read_seq = MAX(thread_read_state.last_read_seq, excluded.last_read_seq), updated_at = excluded.updated_at`)
        .run(threadId, userId, clamped, direct ? 'thread_member' : 'task_viewer', at, at)
      if (direct) this.db.prepare(`UPDATE thread_members SET last_read_seq = MAX(last_read_seq, ?) WHERE thread_id = ? AND user_id = ?`)
        .run(clamped, threadId, userId)
      return Math.max(existing?.lastReadSeq ?? 0, clamped)
    }).immediate()
  }

  removeThreadMember(threadId: string, actorId: string, targetUserId: string): ThreadMember[] {
    return this.db.transaction(() => {
      const authz = requireThreadAuthz(this.db, actorId, threadId)
      if (!authz.capabilities.canManageMembers) throw forbidden('Thread member management capability required')
      const target = this.db.prepare<[string, string], { role: 'owner' | 'member' }>(
        'SELECT role FROM thread_members WHERE thread_id = ? AND user_id = ?',
      ).get(threadId, targetUserId)
      if (!target) throw notFound()
      if (target.role === 'owner' && this.db.prepare<[string], { count: number }>(
        "SELECT count(*) AS count FROM thread_members WHERE thread_id = ? AND role = 'owner'",
      ).get(threadId)!.count <= 1) throw new ApiError(409, 'last_thread_owner', 'A thread must retain one owner')
      const at = new Date().toISOString()
      this.db.prepare('DELETE FROM thread_members WHERE thread_id = ? AND user_id = ?').run(threadId, targetUserId)
      this.db.prepare('UPDATE threads SET membership_revision = membership_revision + 1, updated_at = ? WHERE id = ?').run(at, threadId)
      const invalidated = this.db.prepare(`UPDATE node_files SET expires_at = ?, gc_claimed_at = ?
        WHERE thread_id = ? AND uploaded_by = ? AND node_id IS NULL AND gc_claimed_at IS NULL`).run(at, at, threadId, targetUserId).changes
      this.db.prepare(`INSERT OR IGNORE INTO expired_stages (file_id, thread_id, uploaded_by)
        SELECT id, thread_id, uploaded_by FROM node_files WHERE thread_id = ? AND uploaded_by = ? AND node_id IS NULL AND gc_claimed_at IS NOT NULL`).run(threadId, targetUserId)
      this.db.prepare(`UPDATE idempotency_keys SET http_status = 410, response_json = ?, updated_at = ?
        WHERE protocol IN ('v1', 'v2') AND scope = ? AND actor_id = ? AND http_status = 201
          AND EXISTS (SELECT 1 FROM node_files f WHERE f.id = json_extract(response_json, '$.file.id')
            AND f.thread_id = ? AND f.uploaded_by = ? AND f.node_id IS NULL AND f.gc_claimed_at IS NOT NULL)`).run(
        JSON.stringify({ error: { code: 'stage_expired', message: 'Uploaded file stage expired; upload again with a new Idempotency-Key' } }), at,
        'upload:' + threadId, targetUserId, threadId, targetUserId,
      )
      audit(this.db, { actorId: actorId, action: 'thread.member_removed', objectType: 'thread', objectId: threadId,
        metadata: { targetUserId, invalidatedStageCount: invalidated, membershipRevision: authz ? (this.db.prepare<[string], number>('SELECT membership_revision FROM threads WHERE id = ?').pluck().get(threadId) as number) : 0 } })
      return this.members(threadId)
    }).immediate()
  }

  transferThreadOwner(threadId: string, actorId: string, newOwnerUserId: string): ThreadMember[] {
    return this.db.transaction(() => {
      const authz = requireThreadAuthz(this.db, actorId, threadId)
      if (!authz.capabilities.canTransferOwner) throw forbidden('Thread owner transfer capability required')
      if (newOwnerUserId === actorId) throw invalid('New owner must differ from current owner')
      const target = this.db.prepare<[string, string], { disabledAt: string | null }>(`SELECT u.disabled_at AS disabledAt
        FROM users u JOIN thread_members m ON m.user_id = u.id AND m.thread_id = ? WHERE u.id = ?`).get(threadId, newOwnerUserId)
      if (!target || target.disabledAt !== null) throw invalid('New owner must be an active thread member')
      const at = new Date().toISOString()
      this.db.prepare("UPDATE thread_members SET role = 'member' WHERE thread_id = ? AND user_id = ?").run(threadId, actorId)
      this.db.prepare("UPDATE thread_members SET role = 'owner' WHERE thread_id = ? AND user_id = ?").run(threadId, newOwnerUserId)
      this.db.prepare('UPDATE threads SET membership_revision = membership_revision + 1, updated_at = ? WHERE id = ?').run(at, threadId)
      audit(this.db, { actorId, action: 'thread.owner_transferred', objectType: 'thread', objectId: threadId, metadata: { newOwnerUserId } })
      return this.members(threadId)
    }).immediate()
  }

  attachTask(threadId: string, actorId: string, taskId: string): V2Thread {
    return this.db.transaction(() => {
      const authz = requireThreadAuthz(this.db, actorId, threadId)
      if (!authz.capabilities.canManageMounts) throw forbidden('Thread mount management capability required')
      if (!canViewTask(this.db, actorId, taskId)) throw notFound()
      if (effectiveTaskRole(this.db, actorId, taskId) !== 'admin') throw forbidden('Target task admin role required')
      const current = authz.mountTaskIds
      checkAntichain(this.db, [...current, taskId])
      const at = new Date().toISOString()
      const inserted = this.db.prepare('INSERT OR IGNORE INTO thread_tasks (thread_id, task_id, attached_by, attached_at) VALUES (?, ?, ?, ?)').run(threadId, taskId, actorId, at)
      if (inserted.changes) {
        this.db.prepare('UPDATE threads SET mount_revision = mount_revision + 1, updated_at = ? WHERE id = ?').run(at, threadId)
        audit(this.db, { actorId, action: 'thread.task_attached', objectType: 'thread', objectId: threadId, metadata: { taskId } })
      }
      return this.threadV2(threadId, actorId)
    }).immediate()
  }

  detachTask(threadId: string, actorId: string, taskId: string): V2Thread {
    return this.db.transaction(() => {
      const authz = requireThreadAuthz(this.db, actorId, threadId)
      if (!authz.capabilities.canManageMounts) throw forbidden('Thread mount management capability required')
      if (!authz.mountTaskIds.includes(taskId)) throw notFound()
      const next = authz.mountTaskIds.filter(id => id !== taskId)
      checkAntichain(this.db, next)
      const at = new Date().toISOString()
      this.db.prepare('DELETE FROM thread_tasks WHERE thread_id = ? AND task_id = ?').run(threadId, taskId)
      this.db.prepare('UPDATE threads SET mount_revision = mount_revision + 1, updated_at = ? WHERE id = ?').run(at, threadId)
      audit(this.db, { actorId, action: 'thread.task_detached', objectType: 'thread', objectId: threadId, metadata: { taskId } })
      return this.threadV2(threadId, actorId)
    }).immediate()
  }

  moveTask(threadId: string, actorId: string, fromTaskId: string, toTaskId: string): V2Thread {
    return this.db.transaction(() => {
      const authz = requireThreadAuthz(this.db, actorId, threadId)
      if (!authz.capabilities.canManageMounts) throw forbidden('Thread mount management capability required')
      if (fromTaskId === toTaskId) throw invalid('Source and target tasks must differ')
      if (!authz.mountTaskIds.includes(fromTaskId)) throw invalid('Source task is not mounted')
      if (!canViewTask(this.db, actorId, toTaskId)) throw notFound()
      if (effectiveTaskRole(this.db, actorId, toTaskId) !== 'admin') throw forbidden('Target task admin role required')
      const next = [...new Set([...authz.mountTaskIds.filter(id => id !== fromTaskId), toTaskId])]
      checkAntichain(this.db, next)
      const at = new Date().toISOString()
      this.db.prepare('DELETE FROM thread_tasks WHERE thread_id = ? AND task_id = ?').run(threadId, fromTaskId)
      this.db.prepare('INSERT OR IGNORE INTO thread_tasks (thread_id, task_id, attached_by, attached_at) VALUES (?, ?, ?, ?)').run(threadId, toTaskId, actorId, at)
      this.db.prepare('UPDATE threads SET mount_revision = mount_revision + 1, updated_at = ? WHERE id = ?').run(at, threadId)
      audit(this.db, { actorId, action: 'thread.task_moved', objectType: 'thread', objectId: threadId, metadata: { fromTaskId, toTaskId } })
      return this.threadV2(threadId, actorId)
    }).immediate()
  }

  private nodeDto(row: NodeRow, files: NodeFile[]): ThreadNode {
    const { mentionsJson, authorJson, packetJson, kind, ...fields } = row
    const node = { ...fields, author: JSON.parse(authorJson) as User, mentions: JSON.parse(mentionsJson) as string[], files }
    return kind === 'handoff' ? { ...node, kind, packet: JSON.parse(packetJson!) as HandoffPacketV1 } : { ...node, kind, packet: null }
  }

  private nodeRows(threadId: string, sinceSeq: number, kind?: NodeKind): NodeRow[] {
    return this.db.prepare<[string, number, NodeKind | null, NodeKind | null], NodeRow>(`
      SELECT n.id, n.thread_id AS threadId, n.seq, n.kind, n.author_id AS authorId, n.reply_to_seq AS replyToSeq,
        n.mentions_json AS mentionsJson, n.body_text AS bodyText, n.packet_json AS packetJson, n.created_at AS createdAt,
        ${personJson} AS authorJson
      FROM thread_nodes AS n JOIN users AS u ON u.id = n.author_id
      WHERE n.thread_id = ? AND n.seq > ? AND (? IS NULL OR n.kind = ?) ORDER BY n.seq
    `).all(threadId, sinceSeq, kind ?? null, kind ?? null)
  }

  nodes(threadId: string, sinceSeq: number, kind?: NodeKind, files?: NodeFile[]): ThreadNode[] {
    const linkedFiles = files ?? this.db.prepare<[string, string, number, NodeKind | null, NodeKind | null], NodeFile>(`
      SELECT ${fileColumns} FROM node_files
      WHERE thread_id = ? AND node_id IN (
        SELECT id FROM thread_nodes WHERE thread_id = ? AND seq > ? AND (? IS NULL OR kind = ?)
      ) ORDER BY created_at, id
    `).all(threadId, threadId, sinceSeq, kind ?? null, kind ?? null)
    const byNode = new Map<string, NodeFile[]>()
    for (const file of linkedFiles) {
      if (file.nodeId === null) continue
      const linked = byNode.get(file.nodeId) ?? []
      linked.push(file)
      byNode.set(file.nodeId, linked)
    }
    return this.nodeRows(threadId, sinceSeq, kind).map(row => this.nodeDto(row, byNode.get(row.id) ?? []))
  }

  appendNode(threadId: string, userId: string, input: AppendNodeRequest): ThreadNode {
    return this.appendNodeInternal(threadId, userId, input).node
  }

  appendNodeV2(threadId: string, userId: string, input: AppendNodeV2, cookie = false): { node: ThreadNode; autoJoined: boolean } {
    return this.db.transaction(() => this.appendNodeInternal(threadId, userId, input, cookie)).immediate()
  }

  private appendNodeInternal(threadId: string, userId: string, input: AppendNodeRequest | AppendNodeV2, cookie = false): { node: ThreadNode; autoJoined: boolean } {
    const authz = requireThreadAuthz(this.db, userId, threadId)
    if (authz.status === 'archived') throw archived()
    if (!authz.capabilities.canReply) throw forbidden('Thread reply capability required')
    const thread = this.db.prepare<[string], {
      latestSeq: number; liveStateJson: string; status: ThreadStatus; discussionMode: 'open' | 'private'; membershipRevision: number; mountRevision: number
    }>(`SELECT latest_seq AS latestSeq, live_state_json AS liveStateJson, status,
      discussion_mode AS discussionMode, membership_revision AS membershipRevision, mount_revision AS mountRevision
      FROM threads WHERE id = ?`).get(threadId)
    if (!thread) throw notFound()
    const currentMemberIds = this.members(threadId).map(member => member.userId).sort()
    const activeAudience = activeAudienceUserIds(this.db, threadId)
    const currentRecipientIds = [...new Set([...currentMemberIds, ...activeAudience])].sort()
    const audienceConflict = (reason: 'membership' | 'mounts' | 'recipients' | 'members', message: string): never => {
      throw new ApiError(409, 'audience_changed', message, {
        reason, currentMembershipRevision: thread.membershipRevision, currentMountRevision: thread.mountRevision,
        currentMemberIds, currentRecipientIds,
      })
    }
    const v2Input = input as Partial<AppendNodeV2>
    if (v2Input.expectedMembershipRevision !== undefined && v2Input.expectedMembershipRevision !== thread.membershipRevision) {
      audienceConflict('membership', 'Thread membership changed')
    }
    if (v2Input.expectedMountRevision !== undefined && v2Input.expectedMountRevision !== thread.mountRevision) {
      audienceConflict('mounts', 'Thread task mounts changed')
    }
    if (v2Input.expectedRecipientIds !== undefined) {
      const expectedRecipientIds = [...new Set(v2Input.expectedRecipientIds)].sort()
      if (expectedRecipientIds.length !== currentRecipientIds.length || expectedRecipientIds.some((id, index) => id !== currentRecipientIds[index])) {
        audienceConflict('recipients', 'Thread audience changed')
      }
    }
    if (input.expectedMemberIds !== undefined) {
      const expectedMemberIds = [...new Set(input.expectedMemberIds)].sort()
      if (expectedMemberIds.length !== currentMemberIds.length || expectedMemberIds.some((id, index) => id !== currentMemberIds[index])) {
        audienceConflict('members', 'Thread membership changed')
      }
    }
    const attachments: NodeAttachmentInput[] = input.attachments ?? input.fileIds?.map(fileId => ({ fileId })) ?? []
    const draftId = 'consumeDraftId' in input ? input.consumeDraftId : undefined
    if (draftId && 'consumeDraftId' in input) {
      if (!cookie) throw forbidden('Web confirmation required')
      checkAppend(this.db, userId, threadId, 'handoff')
      const draft = readDraft(this.db, userId, draftId)
      if (draft.threadId !== threadId) throw notFound()
      if (draft.revision !== input.expectedDraftRevision) throw new ApiError(409, 'draft_stale', 'Revision changed')
      if (!input.expectedRecipientIds || input.expectedMembershipRevision === undefined || input.expectedMountRevision === undefined)
        audienceConflict('recipients', 'Audience confirmation required')
      if (JSON.parse(thread.liveStateJson).latestHandoffSeq !== input.expectedLatestHandoffSeq)
        throw new ApiError(409, 'handoff_stale', 'Handoff changed')
      if (attachments.length !== draft.files.length || draft.files.some(file =>
        !attachments.some(a => a.fileId === file.fileId && a.replacesFileId === file.replacesFileId))) throw claimConflict()
    }
    if (new Set(attachments.map(item => item.fileId)).size !== attachments.length) throw invalidAttachment('Duplicate attachment')
    const seq = thread.latestSeq + 1
    if (input.replyToSeq !== undefined && input.replyToSeq > thread.latestSeq) throw invalid('replyToSeq must reference an earlier node')
    const packet = input.kind === 'handoff' ? { ...input.packet } : null
    if (packet && !packet.refs?.length) delete packet.refs
    const askRecipients = packet?.ask?.flatMap(ask => ask.toUserIds ?? []) ?? []
    const mentions = [...new Set([...(input.mentions ?? []), ...askRecipients])]
    const audience = thread.discussionMode === 'open' ? activeAudience : new Set(currentMemberIds)
    if (mentions.some(id => !audience.has(id))) {
      throw invalid(thread.discussionMode === 'open'
        ? 'mentions and ask recipients must reference active thread audience'
        : 'mentions and ask recipients must reference thread members')
    }
    const handoffExists = this.db.prepare("SELECT 1 FROM thread_nodes WHERE thread_id = ? AND seq = ? AND kind = 'handoff'")
    if (packet?.supersedes?.some(item => !handoffExists.get(threadId, item.targetSeq))) {
      throw invalid('supersedes must reference an earlier handoff in this thread')
    }

    let autoJoined = false
    if (authz.discussionMode === 'open' && !authz.isDirectMember) {
      const existingRead = this.db.prepare<[string, string], { lastReadSeq: number }>(
        'SELECT last_read_seq AS lastReadSeq FROM thread_read_state WHERE thread_id = ? AND user_id = ?',
      ).get(threadId, userId)
      const lastReadSeq = existingRead?.lastReadSeq ?? 0
      const at = new Date().toISOString()
      this.db.prepare(`INSERT INTO thread_members (thread_id, user_id, role, last_read_seq, joined_at)
        VALUES (?, ?, 'member', ?, ?)`).run(threadId, userId, lastReadSeq, at)
      this.db.prepare(`INSERT OR IGNORE INTO thread_read_state
        (thread_id, user_id, last_read_seq, source, first_seen_at, updated_at) VALUES (?, ?, ?, 'thread_member', ?, ?)`)
        .run(threadId, userId, lastReadSeq, at, at)
      this.db.prepare('UPDATE threads SET membership_revision = membership_revision + 1 WHERE id = ?').run(threadId)
      const membershipRevision = this.db.prepare<[string], number>('SELECT membership_revision FROM threads WHERE id = ?').pluck().get(threadId) as number
      audit(this.db, { actorId: userId, action: 'thread.member_auto_joined', objectType: 'thread', objectId: threadId,
        metadata: { userId, nodeKind: input.kind, membershipRevision } })
      autoJoined = true
    }

    const id = `nod_${randomUUID()}`
    const at = new Date().toISOString()
    this.db.prepare(`INSERT INTO thread_nodes
      (id, thread_id, seq, kind, author_id, reply_to_seq, mentions_json, body_text, packet_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, threadId, seq, input.kind, userId, input.replyToSeq ?? null, JSON.stringify(mentions),
        input.bodyText ?? '', packet === null ? null : JSON.stringify(packet), at)
    applyRequests(this.db, userId, threadId, seq, input, at)
    const updatedArtifacts = new Set<string>()
    const published = attachments.map(({ fileId, replacesFileId, note }) => {
      const stage = this.db.prepare<[string, string, string], { draftOnly: number; expires: string | null; claimed: string | null }>(`
        SELECT draft_only AS draftOnly, expires_at AS expires, gc_claimed_at AS claimed FROM node_files
        WHERE id = ? AND thread_id = ? AND uploaded_by = ? AND node_id IS NULL
      `).get(fileId, threadId, userId)
      if (!stage) {
        if (this.db.prepare('SELECT 1 FROM expired_stages WHERE file_id = ? AND thread_id = ? AND uploaded_by = ?')
          .get(fileId, threadId, userId)) throw expired(fileId)
        throw claimConflict()
      }
      if (stage.draftOnly && !draftId) throw forbidden('Web confirmation required')
      if (stage.claimed !== null || (stage.expires !== null && stage.expires <= at)) throw expired(fileId)
      let artifactId = fileId
      let versionNo = 1
      if (replacesFileId) {
        const pred = this.db.prepare<[string, string], { artifactId: string }>(`
          SELECT artifact_id AS artifactId FROM node_files WHERE id = ? AND thread_id = ? AND node_id IS NOT NULL
        `).get(replacesFileId, threadId)
        if (!pred) throw invalidAttachment('Replacement must reference a published file in this thread')
        artifactId = pred.artifactId
        if (updatedArtifacts.has(artifactId)) throw invalidAttachment('Cannot update a series twice in one node')
        const tip = this.db.prepare<[string, string], VersionConflictTip>(`
          SELECT f.id AS fileId, f.filename, f.version_no AS versionNo, n.seq AS nodeSeq, n.kind AS nodeKind,
            f.uploaded_by AS uploadedBy, u.display_name AS authorDisplayName, f.created_at AS createdAt
          FROM node_files f JOIN thread_nodes n ON n.id = f.node_id JOIN users u ON u.id = f.uploaded_by
          WHERE f.thread_id = ? AND f.artifact_id = ? AND f.node_id IS NOT NULL ORDER BY f.version_no DESC LIMIT 1
        `).get(threadId, artifactId)!
        if (tip.fileId !== replacesFileId) throw new ApiError(409, 'version_conflict', 'A newer version exists', {
          fileId, artifactId, expectedFileId: replacesFileId, currentTip: tip,
        })
        versionNo = tip.versionNo + 1
      }
      updatedArtifacts.add(artifactId)
      const result = this.db.prepare(`
        UPDATE node_files SET node_id = ?, draft_only = 0, artifact_id = ?, version_no = ?, replaces_file_id = ?, note = ?, expires_at = NULL
        WHERE id = ? AND thread_id = ? AND uploaded_by = ? AND node_id IS NULL AND gc_claimed_at IS NULL
      `).run(id, artifactId, versionNo, replacesFileId ?? null, note ?? null, fileId, threadId, userId)
      if (result.changes !== 1) throw claimConflict()
      const replacedFileIds = packet && replacesFileId ? this.db.prepare<[string, string, number], { id: string }>(`
        SELECT id FROM node_files WHERE thread_id = ? AND artifact_id = ? AND node_id IS NOT NULL AND version_no < ?
      `).all(threadId, artifactId, versionNo).map(row => row.id) : []
      return [fileId, replacedFileIds] as const
    })
    const files = this.db.prepare<[string, string], NodeFile>(`
      SELECT ${fileColumns} FROM node_files WHERE thread_id = ? AND node_id = ? ORDER BY created_at, id
    `).all(threadId, id)
    if (packet) {
      const lineage = new Map(published)
      const liveState = reduceThreadLiveState(JSON.parse(thread.liveStateJson) as ThreadLiveState, {
        seq, packet, files: files.map(file => ({
          fileId: file.id, filename: file.filename, sha256: file.sha256, sizeBytes: file.sizeBytes, replacedFileIds: lineage.get(file.id),
        })),
      })
      this.db.prepare('UPDATE threads SET live_state_json = ? WHERE id = ?').run(JSON.stringify(liveState), threadId)
    }
    this.db.prepare('UPDATE threads SET latest_seq = ?, updated_at = ? WHERE id = ?').run(seq, at, threadId)
    if (draftId && this.db.prepare(`UPDATE private_drafts SET consumed_at=?, updated_at=?, published_node_id=?, payload_json='{}'
      WHERE id=? AND consumed_at IS NULL`).run(at, at, id, draftId).changes !== 1)
      throw new ApiError(409, 'draft_already_consumed', 'Already published')
    return { node: this.nodeDto(this.nodeRows(threadId, seq - 1)[0], files), autoJoined }
  }

  files(threadId: string): NodeFile[] {
    return this.db.prepare<[string], NodeFile>(`SELECT ${fileColumns} FROM node_files WHERE thread_id = ? AND node_id IS NOT NULL ORDER BY created_at, id`)
      .all(threadId)
  }

  checkUpload(threadId: string, userId: string, size: number, protocol: 'v1' | 'v2' = 'v1', replayKey?: string) {
    const authz = requireThreadAuthz(this.db, userId, threadId)
    if (authz.status === 'archived') throw archived()
    if (!authz.capabilities.canView) throw notFound()
    if (!authz.capabilities.canUpload) throw forbidden('Thread upload capability required')
    // A replay must still pass the body hash check, but consumes no additional quota.
    if (replayKey && this.db.prepare<[string, string, string, string], unknown>(`SELECT 1 FROM idempotency_keys
      WHERE protocol = ? AND key = ? AND actor_id = ? AND scope = ?`).get(protocol, replayKey, userId, 'upload:' + threadId)) return
    const usage = this.db.prepare<[string], { count: number; bytes: number }>(`
      SELECT count(*) AS count, coalesce(sum(size_bytes), 0) AS bytes FROM node_files
      WHERE uploaded_by = ? AND node_id IS NULL
    `).get(userId)!
    if (usage.count >= this.config.maxStagedFilesPerUser || usage.bytes >= this.config.maxStagedBytesPerUser ||
      usage.bytes + size > this.config.maxStagedBytesPerUser) {
      throw new ApiError(413, 'staged_quota_exceeded', 'Staged file quota exceeded')
    }
  }

  checkUploadReplay(fileId: string) {
    const expiredStage = this.db.prepare(`SELECT 1 FROM node_files WHERE id = ? AND node_id IS NULL
      AND (gc_claimed_at IS NOT NULL OR expires_at <= ?)`).get(fileId, new Date().toISOString())
    if (expiredStage) throw expired()
  }

  insertFile(file: NodeFile, storageKey: string, protocol: 'v1' | 'v2' = 'v1', draftOnly = false): NodeFile {
    this.checkUpload(file.threadId, file.uploadedBy, file.sizeBytes, protocol)
    const ttl = draftOnly ? Math.min(this.config.stageTtlMs, 86400000) : this.config.stageTtlMs
    const expires = new Date(Date.now() + ttl).toISOString()
    this.db.prepare(`INSERT INTO node_files (id, thread_id, filename, storage_key, mime_type, sha256, size_bytes, uploaded_by, created_at, expires_at, draft_only)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(file.id, file.threadId, file.filename, storageKey, file.mimeType, file.sha256, file.sizeBytes, file.uploadedBy, file.createdAt, expires, Number(draftOnly))
    return file
  }

  async cleanupExpiredStages(storage: StorageDriver, now: Date) {
    const at = now.toISOString()
    const claimed = this.db.transaction(() => {
      // A stage may have been claimed early or had its expiry shortened.
      this.db.prepare(`UPDATE private_drafts SET expires_at=? WHERE consumed_at IS NULL AND EXISTS (
        SELECT 1 FROM json_each(COALESCE(json_extract(payload_json,'$.attachments'),json_array(json_extract(payload_json,'$.attachment')))) a
        LEFT JOIN node_files f ON f.id=json_extract(a.value,'$.fileId')
        WHERE a.value IS NOT NULL AND (f.id IS NULL OR f.gc_claimed_at IS NOT NULL OR f.expires_at<=?))`).run(at, at)
      this.db.prepare("UPDATE private_drafts SET payload_json='{}' WHERE consumed_at IS NULL AND expires_at<=?").run(at)
      this.db.prepare('DELETE FROM private_drafts WHERE consumed_at IS NULL AND expires_at<=?').run(at)
      this.db.prepare(`UPDATE node_files SET gc_claimed_at = ?
        WHERE node_id IS NULL AND gc_claimed_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?`).run(at, at)
      const rows = this.db.prepare<[], { id: string; storageKey: string }>(`
        SELECT id, storage_key AS storageKey FROM node_files WHERE node_id IS NULL AND gc_claimed_at IS NOT NULL
      `).all()
      if (!rows.length) return rows
      this.db.exec(`INSERT OR IGNORE INTO expired_stages SELECT id, thread_id, uploaded_by
        FROM node_files WHERE node_id IS NULL AND gc_claimed_at IS NOT NULL`)
      const { code, message } = expired()
      this.db.prepare(`UPDATE idempotency_keys SET http_status = 410, response_json = ?, updated_at = ?
        WHERE scope LIKE 'upload:%' AND http_status = 201 AND EXISTS (
          SELECT 1 FROM node_files f WHERE f.id = json_extract(response_json, '$.file.id')
          AND scope = 'upload:' || f.thread_id AND actor_id = f.uploaded_by AND f.node_id IS NULL AND f.gc_claimed_at IS NOT NULL
        )`).run(JSON.stringify({ error: { code, message } }), at)
      return rows
    }).immediate()
    if (!claimed.length) return { reclaimed: 0, failed: 0 }
    const removed: string[] = []
    for (const row of claimed) {
      try {
        await storage.delete(row.storageKey)
        removed.push(row.id)
      } catch {
        // Keep the claim so the next pass can retry even after a restart.
      }
    }
    const reclaimed = this.db.transaction(() => {
      const remove = this.db.prepare('DELETE FROM node_files WHERE id = ? AND node_id IS NULL AND gc_claimed_at IS NOT NULL')
      return removed.reduce((count, id) => count + remove.run(id).changes, 0)
    }).immediate()
    return { reclaimed, failed: claimed.length - removed.length }
  }

  vaultFiles(threadId: string, userId: string, query: ListThreadFilesQuery): ThreadFilesResponse {
    return this.db.transaction(() => {
      requireThreadAuthz(this.db, userId, threadId)
      const latestSeq = this.db.prepare<[string], number>('SELECT latest_seq FROM threads WHERE id = ?').pluck().get(threadId)!
      const { artifactId, view, limit } = query
      let snapshotSeq = query.snapshotSeq ?? latestSeq
      let beforeSeq: number | null = null
      let beforeId: string | null = null
      if (query.cursor) {
        try {
          const [thread, mode, series, snapshot, seq, id] = JSON.parse(Buffer.from(query.cursor, 'base64url').toString())
          if (thread !== threadId || mode !== view || series !== (artifactId ?? null) ||
            !Number.isSafeInteger(snapshot) || snapshot < 0 || (query.snapshotSeq !== undefined && snapshot !== query.snapshotSeq) ||
            !Number.isSafeInteger(seq) || seq < 1 || seq > snapshot || typeof id !== 'string') throw new Error()
          snapshotSeq = snapshot
          beforeSeq = seq
          beforeId = id
        } catch {
          throw invalid('Invalid file cursor')
        }
      }
      if (snapshotSeq > latestSeq) throw invalid('Snapshot is ahead of the thread')
      const latest = !artifactId && view === 'latest'
      // Rank within the snapshot first. Each series can advance only once per node.
      const rows = this.db.prepare<Record<string, string | number | null>, VaultRow>(`
        WITH versions AS (
          SELECT f.id AS fileId, f.artifact_id AS artifactId, f.version_no AS versionNo,
            f.replaces_file_id AS replacesFileId, f.filename, f.mime_type AS mimeType, f.sha256, f.size_bytes AS sizeBytes,
            f.note, f.meta_json AS metaJson, f.node_id AS nodeId, n.seq AS nodeSeq, n.kind AS nodeKind,
            f.uploaded_by AS uploadedBy, ${personJson} AS authorJson, f.created_at AS createdAt
            ${latest ? `, count(*) OVER (PARTITION BY f.artifact_id) AS versionCount,
              first_value(CASE WHEN n.kind = 'handoff' THEN f.id END) OVER (
                PARTITION BY f.artifact_id ORDER BY (n.kind = 'handoff') DESC, f.version_no DESC
              ) AS latestAgentFileId,
              max(f.version_no) OVER (PARTITION BY f.artifact_id) AS tip` : ''}
          FROM node_files f JOIN thread_nodes n ON n.id = f.node_id JOIN users u ON u.id = n.author_id
          WHERE f.thread_id = @threadId AND f.node_id IS NOT NULL AND n.seq <= @snapshotSeq
            AND (@artifactId IS NULL OR f.artifact_id = @artifactId)
        )
        SELECT * FROM versions WHERE ${latest ? 'versionNo = tip AND' : ''}
          (@beforeSeq IS NULL OR (nodeSeq, fileId) < (@beforeSeq, @beforeId))
        ORDER BY ${artifactId ? 'versionNo DESC' : 'nodeSeq DESC, fileId DESC'} LIMIT @limit
      `).all({ threadId, snapshotSeq, artifactId: artifactId ?? null, beforeSeq, beforeId, limit: limit + 1 })
      const items = rows.slice(0, limit).map(({ authorJson, metaJson, tip, ...file }: VaultRow & { tip?: number }) => ({
        ...file, author: JSON.parse(authorJson) as User, meta: metaJson ? JSON.parse(metaJson) : null,
        agentEligible: file.nodeKind === 'handoff',
      }))
      const last = items.at(-1)
      const nextCursor = rows.length > limit && last ? Buffer.from(JSON.stringify(
        [threadId, view, artifactId ?? null, snapshotSeq, last.nodeSeq, last.fileId],
      )).toString('base64url') : null
      return { snapshotSeq, items, nextCursor }
    })()
  }

  downloadFile(fileId: string, userId: string): FileRow {
    const owner = this.db.prepare<[string], { threadId: string }>('SELECT thread_id AS threadId FROM node_files WHERE id = ? AND node_id IS NOT NULL').get(fileId)
    if (!owner || !authorizeThread(this.db, userId, owner.threadId)) throw notFound()
    const file = this.db.prepare<[string], FileRow>(`SELECT ${fileColumns}, storage_key AS storageKey
      FROM node_files WHERE id = ? AND node_id IS NOT NULL`)
      .get(fileId)
    if (!file) throw notFound()
    return file
  }

  syncSummary(userId: string, filter?: Set<string>): SyncSummary {
    let totalUnreadThreads = 0
    let totalUnreadNodes = 0
    const threads: SyncThread[] = []
    for (const row of this.threadRows(userId)) {
      const counts = unread(row)
      if (counts.unreadCount > 0) totalUnreadThreads++
      totalUnreadNodes += counts.unreadCount
      if (filter === undefined || filter.has(row.id)) {
        threads.push({ threadId: row.id, title: row.title, status: row.status, ...counts, latestNode: latestNode(row) })
      }
    }
    return { totalUnreadThreads, totalUnreadNodes, threads }
  }

  syncSummaryV2(userId: string, filter?: Set<string>): SyncSummary {
    let totalUnreadThreads = 0
    let totalUnreadNodes = 0
    const threads: SyncThread[] = []
    for (const thread of this.threadsV2(userId)) {
      if (thread.unreadCount > 0) totalUnreadThreads++
      totalUnreadNodes += thread.unreadCount
      if (filter === undefined || filter.has(thread.id)) {
        threads.push({ threadId: thread.id, title: thread.title, status: thread.status,
          latestSeq: thread.latestSeq, lastReadSeq: thread.lastReadSeq, unreadCount: thread.unreadCount,
          hasUnreadMention: thread.hasUnreadMention, latestNode: thread.latestNodeSummary })
      }
    }
    return { totalUnreadThreads, totalUnreadNodes, threads }
  }

  sessionSyncSummaryV2(userId: string, threadId: string, sinceSeq: number) {
    const summary = this.syncSummaryV2(userId, new Set([threadId]))
    const visible = authorizeThread(this.db, userId, threadId)
    if (!visible) throw notFound()
    const row = this.db.prepare<[string, number, string], NodePreviewRow & { count: number }>(`
      SELECT COUNT(*) OVER () AS count, n.seq AS latestSeq, n.kind AS latestKind,
        n.author_id AS latestAuthorId, u.display_name AS latestAuthorDisplayName, n.body_text AS latestBodyText,
        json_extract(n.packet_json, '$.conclusion') AS latestConclusion, n.created_at AS latestNodeCreatedAt
      FROM thread_nodes AS n JOIN users AS u ON u.id = n.author_id
      WHERE n.thread_id = ? AND n.seq > ? AND n.author_id <> ? AND n.kind = 'handoff'
      ORDER BY n.seq DESC LIMIT 1
    `).get(threadId, sinceSeq, userId)
    return { ...summary, pending: { count: row?.count ?? 0, latestNode: row ? latestNode(row) : null } }
  }

  sessionSyncSummary(userId: string, threadId: string, sinceSeq: number) {
    const summary = this.syncSummary(userId, new Set([threadId]))
    const row = summary.threads.length ? this.db.prepare<[string, number, string], NodePreviewRow & { count: number }>(`
      SELECT COUNT(*) OVER () AS count, n.seq AS latestSeq, n.kind AS latestKind,
        n.author_id AS latestAuthorId, u.display_name AS latestAuthorDisplayName, n.body_text AS latestBodyText,
        json_extract(n.packet_json, '$.conclusion') AS latestConclusion, n.created_at AS latestNodeCreatedAt
      FROM thread_nodes AS n JOIN users AS u ON u.id = n.author_id
      WHERE n.thread_id = ? AND n.seq > ? AND n.author_id <> ? AND n.kind = 'handoff'
      ORDER BY n.seq DESC LIMIT 1
    `).get(threadId, sinceSeq, userId) : undefined
    return { ...summary, pending: { count: row?.count ?? 0, latestNode: row ? latestNode(row) : null } }
  }
}
