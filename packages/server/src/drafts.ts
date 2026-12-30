import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { requestTargetsSchema, handoffPacketV1Schema, nodeAttachmentInputSchema } from '@local/agent-relay-shared'
import type { RelayDatabase } from './database.js'
import { ApiError, forbidden, notFound } from './http.js'
import { requireThreadAuthz } from './authz.js'

export const draftSchema = z.strictObject({
  threadId: z.string().min(1), baseLatestHandoffSeq: z.number().int().nonnegative(),
  requestTargets: requestTargetsSchema.optional(),
  packet: handoffPacketV1Schema, mentions: z.array(z.string().min(1)).optional(),
  attachment: nodeAttachmentInputSchema.optional(),
  attachments: z.array(nodeAttachmentInputSchema).max(10).optional(),
}).refine(v => !(v.attachment && v.attachments))
  .transform(({attachment, attachments, ...rest}) => ({...rest, attachments: attachments ?? (attachment ? [attachment] : [])}))
  .refine(v => new Set(v.attachments.map(a => a.fileId)).size === v.attachments.length)
type Payload = z.infer<typeof draftSchema>
type Stage = { filename: string; mimeType: string | null; sizeBytes: number; sha256: string; storageKey: string; expiresAt: string }

export function checkAppend(db: RelayDatabase, actor: string, thread: string, kind: 'note' | 'handoff') {
  if (!db.prepare('SELECT 1 FROM users WHERE id=? AND disabled_at IS NULL').get(actor)) throw forbidden('Inactive user')
  const auth = requireThreadAuthz(db, actor, thread)
  if (auth.status === 'archived') throw new ApiError(409, 'thread_archived', 'Thread archived')
  if (!(kind === 'handoff' ? auth.capabilities.canAppendHandoff : auth.capabilities.canReply)) throw forbidden('Cannot append')
}

function stage(db: RelayDatabase, actor: string, thread: string, id: string, now: string) {
  return db.prepare<[string,string,string,string], Stage>(`SELECT filename, mime_type AS mimeType, size_bytes AS sizeBytes,
    sha256, storage_key AS storageKey, expires_at AS expiresAt FROM node_files WHERE id=? AND uploaded_by=? AND thread_id=?
    AND node_id IS NULL AND draft_only=1 AND gc_claimed_at IS NULL AND expires_at>?`).get(id, actor, thread, now)
}

export function createDraft(db: RelayDatabase, actor: string, body: Payload, origin: string) {
  const { threadId, baseLatestHandoffSeq, attachments } = body
  const now = new Date()
  const at = now.toISOString()
  let expiresAt = new Date(+now + 86400000).toISOString()
  for (const attachment of attachments) {
    const file = stage(db, actor, threadId, attachment.fileId, at)
    if (!file || db.prepare(`SELECT 1 FROM private_drafts WHERE consumed_at IS NULL AND
      (staged_file_id=? OR EXISTS (SELECT 1 FROM json_each(payload_json,'$.attachments') WHERE json_extract(value,'$.fileId')=?))`).get(attachment.fileId, attachment.fileId))
      throw new ApiError(409, 'draft_file_unavailable', 'Draft file unavailable')
    if (file.expiresAt < expiresAt) expiresAt = file.expiresAt
  }
  const draftId = 'drf_' + randomUUID()
  db.prepare(`INSERT INTO private_drafts (id, thread_id, owner_id, base_latest_handoff_seq, payload_json,
    staged_file_id, created_at, updated_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(draftId, threadId, actor, baseLatestHandoffSeq, JSON.stringify(body), attachments[0]?.fileId ?? null, at, at, expiresAt)
  return { draftId, threadId, revision: 1, expiresAt, reviewUrl: origin + '/threads/' + encodeURIComponent(threadId) + '?draft=' + draftId }
}

export function readDraft(db: RelayDatabase, actor: string, id: string) {
  const row = db.prepare<[string,string], { threadId: string; payload: string; revision: number; expiresAt: string; consumed: string | null; fileId: string | null }>(
    `SELECT thread_id AS threadId, payload_json AS payload, revision, expires_at AS expiresAt, consumed_at AS consumed,
     staged_file_id AS fileId FROM private_drafts WHERE id=? AND owner_id=?`).get(id, actor)
  if (!row) throw notFound()
  if (row.consumed) throw new ApiError(409, 'draft_already_consumed', 'Already published')
  const now = new Date().toISOString()
  const expired = () => new ApiError(410, 'draft_expired', 'Draft expired')
  if (row.expiresAt <= now) throw expired()
  const payload = draftSchema.parse(JSON.parse(row.payload))
  const files = payload.attachments.map(({fileId, replacesFileId}) => {
    const file = stage(db, actor, row.threadId, fileId, now)
    if (!file) throw expired()
    return { ...file, fileId, replacesFileId }
  })
  return { ...row, payload, files }
}
