import { randomUUID } from 'node:crypto'
import { emptyThreadLiveState, reduceThreadLiveState } from '@local/agent-relay-shared'
import type {
  AppendNodeRequest, CreateThreadRequest, HandoffPacketV1, NodeFile, NodeKind, NodeSummary,
  SyncSummary, SyncThread, Thread, ThreadLiveState, ThreadMember, ThreadNode, ThreadStatus, UpdateThreadRequest, User,
} from '@local/agent-relay-shared'
import type { RelayDatabase } from './database.js'
import { conflict, invalid, notFound } from './http.js'

const fileColumns = `id, thread_id AS threadId, node_id AS nodeId, filename, mime_type AS mimeType,
  sha256, size_bytes AS sizeBytes, uploaded_by AS uploadedBy, created_at AS createdAt`
const personJson = `json_object('id', u.id, 'username', u.username, 'displayName', u.display_name,
  'email', u.email, 'createdAt', u.created_at)`

type ThreadRow = Pick<Thread, 'id' | 'title' | 'createdBy' | 'status' | 'createdAt' | 'updatedAt' | 'lastReadSeq' | 'latestSeq'> & {
  liveStateJson: string
  hasUnreadMention: number
  latestKind: NodeKind | null
  latestAuthorId: string | null
  latestAuthorDisplayName: string | null
  latestBodyText: string | null
  latestConclusion: string | null
  latestNodeCreatedAt: string | null
}
type BaseNode = Pick<ThreadNode, 'id' | 'threadId' | 'seq' | 'authorId' | 'replyToSeq' | 'bodyText' | 'createdAt'>
type NodeRow = BaseNode & { kind: NodeKind; authorJson: string; mentionsJson: string; packetJson: string | null }
type FileRow = NodeFile & { storageKey: string }

function latestNode(row: ThreadRow): NodeSummary | null {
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
    latestSeq: row.latestSeq, lastReadSeq: row.lastReadSeq, unreadCount: row.latestSeq - row.lastReadSeq,
    hasUnreadMention: row.hasUnreadMention === 1,
  }
}

export class RelayStore {
  constructor(private readonly db: RelayDatabase) {}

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
        m.last_read_seq AS lastReadSeq,
        n.kind AS latestKind, n.author_id AS latestAuthorId, u.display_name AS latestAuthorDisplayName, n.body_text AS latestBodyText,
        json_extract(n.packet_json, '$.conclusion') AS latestConclusion, n.created_at AS latestNodeCreatedAt,
        EXISTS (SELECT 1 FROM thread_nodes AS pending, json_each(pending.mentions_json) AS mention
          WHERE pending.thread_id = t.id AND pending.seq > m.last_read_seq AND mention.value = m.user_id) AS hasUnreadMention
      FROM thread_members AS m JOIN threads AS t ON t.id = m.thread_id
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
    if (!this.db.prepare('SELECT 1 FROM thread_members WHERE thread_id = ? AND user_id = ?').get(threadId, userId)) {
      throw notFound()
    }
  }

  members(threadId: string): ThreadMember[] {
    return this.db.prepare<[string], Omit<ThreadMember, 'user'> & { userJson: string }>(`
      SELECT m.thread_id AS threadId, m.user_id AS userId, m.role, m.last_read_seq AS lastReadSeq,
        m.joined_at AS joinedAt, ${personJson} AS userJson
      FROM thread_members AS m JOIN users AS u ON u.id = m.user_id
      WHERE thread_id = ? ORDER BY m.role DESC, m.joined_at, u.username
    `).all(threadId).map(({ userJson, ...member }) => ({ ...member, user: JSON.parse(userJson) as User }))
  }

  // Creation, membership changes, and appends run within the caller's immediate transaction.
  createThread(userId: string, input: CreateThreadRequest): Thread {
    const id = `thr_${randomUUID()}`
    const at = new Date().toISOString()
    this.db.prepare(`INSERT INTO threads (id, title, created_by, status, live_state_json, created_at, updated_at)
      VALUES (?, ?, ?, 'open', ?, ?, ?)`)
      .run(id, input.title, userId, JSON.stringify(emptyThreadLiveState()), at, at)
    this.db.prepare("INSERT INTO thread_members (thread_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)")
      .run(id, userId, at)
    this.addMembers(id, input.memberIds ?? [], at)
    if (input.initialNode) this.appendNode(id, userId, input.initialNode)
    return this.thread(id, userId)
  }

  updateThread(threadId: string, userId: string, input: UpdateThreadRequest): Thread {
    return this.db.transaction(() => {
      this.requireMember(threadId, userId)
      this.db.prepare('UPDATE threads SET title = COALESCE(?, title), status = COALESCE(?, status), updated_at = ? WHERE id = ?')
        .run(input.title ?? null, input.status ?? null, new Date().toISOString(), threadId)
      return this.thread(threadId, userId)
    }).immediate()
  }

  addMembers(threadId: string, userIds: string[], at = new Date().toISOString()): ThreadMember[] {
    const exists = this.db.prepare('SELECT 1 FROM users WHERE id = ?')
    const insert = this.db.prepare(`INSERT INTO thread_members (thread_id, user_id, role, joined_at)
      VALUES (?, ?, 'member', ?) ON CONFLICT(thread_id, user_id) DO NOTHING`)
    for (const id of new Set(userIds)) {
      if (!exists.get(id)) throw invalid('memberIds contains an unknown user')
      insert.run(threadId, id, at)
    }
    return this.members(threadId)
  }

  markRead(threadId: string, userId: string, lastReadSeq: number): number {
    const changed = this.db.prepare<[number, string, string], { lastReadSeq: number }>(`
      UPDATE thread_members SET last_read_seq = MAX(last_read_seq,
        MIN(?, (SELECT latest_seq FROM threads WHERE id = thread_members.thread_id)))
      WHERE thread_id = ? AND user_id = ? RETURNING last_read_seq AS lastReadSeq
    `).get(lastReadSeq, threadId, userId)
    if (!changed) throw notFound()
    return changed.lastReadSeq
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
    const thread = this.db.prepare<[string], { latestSeq: number; liveStateJson: string }>(`
      SELECT latest_seq AS latestSeq, live_state_json AS liveStateJson FROM threads WHERE id = ?
    `).get(threadId)
    if (!thread) throw notFound()
    const seq = thread.latestSeq + 1
    if (input.replyToSeq !== undefined && input.replyToSeq > thread.latestSeq) throw invalid('replyToSeq must reference an earlier node')
    const packet = input.kind === 'handoff' ? input.packet : null
    const askRecipients = packet?.ask?.flatMap(ask => ask.toUserIds ?? []) ?? []
    const mentions = [...new Set([...(input.mentions ?? []), ...askRecipients])]
    const memberExists = this.db.prepare('SELECT 1 FROM thread_members WHERE thread_id = ? AND user_id = ?')
    if (mentions.some(id => !memberExists.get(threadId, id))) throw invalid('mentions and ask recipients must reference thread members')
    const handoffExists = this.db.prepare("SELECT 1 FROM thread_nodes WHERE thread_id = ? AND seq = ? AND kind = 'handoff'")
    if (packet?.supersedes?.some(item => !handoffExists.get(threadId, item.targetSeq))) {
      throw invalid('supersedes must reference an earlier handoff in this thread')
    }

    const id = `nod_${randomUUID()}`
    const at = new Date().toISOString()
    this.db.prepare(`INSERT INTO thread_nodes
      (id, thread_id, seq, kind, author_id, reply_to_seq, mentions_json, body_text, packet_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, threadId, seq, input.kind, userId, input.replyToSeq ?? null, JSON.stringify(mentions),
        input.bodyText ?? '', packet === null ? null : JSON.stringify(packet), at)
    const attach = this.db.prepare<[string, string, string], NodeFile>(`
      UPDATE node_files SET node_id = ? WHERE id = ? AND thread_id = ? AND node_id IS NULL RETURNING ${fileColumns}
    `)
    const files = [...new Set(input.fileIds ?? [])].map(fileId => {
      const file = attach.get(id, fileId, threadId)
      if (!file) throw conflict('fileIds must reference unattached files in this thread')
      return file
    }).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    const liveState = packet === null ? thread.liveStateJson : JSON.stringify(reduceThreadLiveState(
      JSON.parse(thread.liveStateJson) as ThreadLiveState,
      { seq, packet, files: files.map(file => ({ fileId: file.id, filename: file.filename, sha256: file.sha256, sizeBytes: file.sizeBytes })) },
    ))
    this.db.prepare('UPDATE threads SET latest_seq = ?, live_state_json = ?, updated_at = ? WHERE id = ?')
      .run(seq, liveState, at, threadId)
    this.markRead(threadId, userId, seq)
    return this.nodeDto(this.nodeRows(threadId, seq - 1)[0], files)
  }

  files(threadId: string): NodeFile[] {
    return this.db.prepare<[string], NodeFile>(`SELECT ${fileColumns} FROM node_files WHERE thread_id = ? ORDER BY created_at, id`)
      .all(threadId)
  }

  insertFile(file: NodeFile, storageKey: string): NodeFile {
    this.db.prepare(`INSERT INTO node_files (id, thread_id, filename, storage_key, mime_type, sha256, size_bytes, uploaded_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(file.id, file.threadId, file.filename, storageKey, file.mimeType, file.sha256, file.sizeBytes, file.uploadedBy, file.createdAt)
    return file
  }

  downloadFile(fileId: string, userId: string): FileRow {
    const file = this.db.prepare<[string, string], FileRow>(`SELECT ${fileColumns}, storage_key AS storageKey
      FROM node_files WHERE id = ? AND EXISTS (SELECT 1 FROM thread_members AS m
      WHERE m.thread_id = node_files.thread_id AND m.user_id = ?)`)
      .get(fileId, userId)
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
}
