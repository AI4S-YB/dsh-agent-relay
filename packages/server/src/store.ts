import { randomUUID } from 'node:crypto'
import { emptyThreadLiveState, reduceThreadLiveState } from '@local/agent-relay-shared'
import type {
  ListThreadFilesQuery, NodeAttachmentInput, ThreadFilesResponse, VaultFile, VersionConflictTip,
  AppendNodeRequest, CreateThreadRequest, HandoffPacketV1, NodeFile, NodeKind, NodeSummary,
  SyncSummary, SyncThread, Thread, ThreadLiveState, ThreadMember, ThreadNode, ThreadStatus, UpdateThreadRequest, User,
} from '@local/agent-relay-shared'
import type { RelayDatabase } from './database.js'
import type { Config } from './config.js'
import type { StorageDriver } from './storage.js'
import { ApiError, invalid, notFound } from './http.js'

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
        m.last_read_seq AS lastReadSeq,
        n.kind AS latestKind, n.author_id AS latestAuthorId, u.display_name AS latestAuthorDisplayName, n.body_text AS latestBodyText,
        json_extract(n.packet_json, '$.conclusion') AS latestConclusion, n.created_at AS latestNodeCreatedAt,
        (SELECT COUNT(*) FROM thread_nodes AS pending WHERE pending.thread_id = t.id
          AND pending.seq > m.last_read_seq AND pending.author_id <> m.user_id) AS unreadCount,
        EXISTS (SELECT 1 FROM thread_nodes AS pending, json_each(pending.mentions_json) AS mention
          WHERE pending.thread_id = t.id AND pending.seq > m.last_read_seq
            AND pending.author_id <> m.user_id AND mention.value = m.user_id) AS hasUnreadMention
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

  requireWritable(threadId: string, userId: string) {
    this.requireMember(threadId, userId)
    const thread = this.db.prepare<[string], { latestSeq: number; liveStateJson: string; status: ThreadStatus }>(`
      SELECT latest_seq AS latestSeq, live_state_json AS liveStateJson, status FROM threads WHERE id = ?
    `).get(threadId)
    if (!thread) throw notFound()
    if (thread.status === 'archived') throw archived()
    return thread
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
    this.addMembers(id, userId, input.memberIds ?? [], at)
    if (input.initialNode) this.appendNode(id, userId, input.initialNode)
    return this.thread(id, userId)
  }

  updateThread(threadId: string, userId: string, input: UpdateThreadRequest): Thread {
    return this.db.transaction(() => {
      const current = this.thread(threadId, userId)
      const owner = current.members.some(member => member.userId === userId && member.role === 'owner')
      if (!owner && input.status !== undefined) {
        throw new ApiError(403, 'forbidden', 'Only the owner may change the thread status')
      }
      if (input.status === current.status && input.title === undefined) return current
      if (current.status === 'archived' && (!input.status || input.status === 'archived')) throw archived()
      this.db.prepare('UPDATE threads SET title = COALESCE(?, title), status = COALESCE(?, status), updated_at = ? WHERE id = ?')
        .run(input.title ?? null, input.status ?? null, new Date().toISOString(), threadId)
      return this.thread(threadId, userId)
    }).immediate()
  }

  addMembers(threadId: string, actor: string, userIds: string[], at = new Date().toISOString()): ThreadMember[] {
    this.requireWritable(threadId, actor)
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
    const thread = this.requireWritable(threadId, userId)
    if (input.expectedMemberIds) {
      const currentMemberIds = this.members(threadId).map(member => member.userId).sort()
      const expected = [...new Set(input.expectedMemberIds)].sort()
      if (expected.length !== currentMemberIds.length || expected.some((id, i) => id !== currentMemberIds[i])) {
        throw new ApiError(409, 'audience_changed', 'Thread membership changed', { currentMemberIds })
      }
    }
    const attachments: NodeAttachmentInput[] = input.attachments ?? input.fileIds?.map(fileId => ({ fileId })) ?? []
    if (new Set(attachments.map(item => item.fileId)).size !== attachments.length) throw invalidAttachment('Duplicate attachment')
    const seq = thread.latestSeq + 1
    if (input.replyToSeq !== undefined && input.replyToSeq > thread.latestSeq) throw invalid('replyToSeq must reference an earlier node')
    const packet = input.kind === 'handoff' ? { ...input.packet } : null
    if (packet && !packet.refs?.length) delete packet.refs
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
    const updatedArtifacts = new Set<string>()
    const published = attachments.map(({ fileId, replacesFileId, note }) => {
      const stage = this.db.prepare<[string, string, string], { expires: string | null; claimed: string | null }>(`
        SELECT expires_at AS expires, gc_claimed_at AS claimed FROM node_files
        WHERE id = ? AND thread_id = ? AND uploaded_by = ? AND node_id IS NULL
      `).get(fileId, threadId, userId)
      if (!stage) {
        if (this.db.prepare('SELECT 1 FROM expired_stages WHERE file_id = ? AND thread_id = ? AND uploaded_by = ?')
          .get(fileId, threadId, userId)) throw expired(fileId)
        throw claimConflict()
      }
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
        UPDATE node_files SET node_id = ?, artifact_id = ?, version_no = ?, replaces_file_id = ?, note = ?, expires_at = NULL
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
    return this.nodeDto(this.nodeRows(threadId, seq - 1)[0], files)
  }

  files(threadId: string): NodeFile[] {
    return this.db.prepare<[string], NodeFile>(`SELECT ${fileColumns} FROM node_files WHERE thread_id = ? AND node_id IS NOT NULL ORDER BY created_at, id`)
      .all(threadId)
  }

  checkUpload(threadId: string, userId: string, size: number, replayKey?: string) {
    this.requireWritable(threadId, userId)
    // A replay must still pass the body hash check, but consumes no additional quota.
    if (replayKey && this.db.prepare('SELECT 1 FROM idempotency_keys WHERE key = ? AND actor_id = ? AND scope = ?')
      .get(replayKey, userId, 'upload:' + threadId)) return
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

  insertFile(file: NodeFile, storageKey: string): NodeFile {
    this.checkUpload(file.threadId, file.uploadedBy, file.sizeBytes)
    const expires = new Date(Date.now() + this.config.stageTtlMs).toISOString()
    this.db.prepare(`INSERT INTO node_files (id, thread_id, filename, storage_key, mime_type, sha256, size_bytes, uploaded_by, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(file.id, file.threadId, file.filename, storageKey, file.mimeType, file.sha256, file.sizeBytes, file.uploadedBy, file.createdAt, expires)
    return file
  }

  async cleanupExpiredStages(storage: StorageDriver, now: Date) {
    const at = now.toISOString()
    const claimed = this.db.transaction(() => {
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
      this.requireMember(threadId, userId)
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
    const file = this.db.prepare<[string, string], FileRow>(`SELECT ${fileColumns}, storage_key AS storageKey
      FROM node_files WHERE id = ? AND node_id IS NOT NULL AND EXISTS (SELECT 1 FROM thread_members AS m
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
