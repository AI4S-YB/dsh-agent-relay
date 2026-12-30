import { randomUUID } from 'node:crypto'
import type { RelayDatabase } from './database.js'
import { canViewTask } from './authz.js'
import { invalid } from './http.js'

export const AUDIT_ACTIONS = [
  'user.created',
  'user.updated',
  'user.disabled',
  'user.enabled',
  'user.role_changed',
  'user.password_changed',
  'user.password_reset',
  'task.created',
  'task.updated',
  'task.member_upserted',
  'task.member_removed',
  'thread.created',
  'thread.updated',
  'thread.member_added',
  'thread.member_removed',
  'thread.owner_transferred',
  'thread.task_attached',
  'thread.task_detached',
  'thread.task_moved',
  'request.responded',
  'request.withdrawn',
  'thread.mode_changed',
  'thread.member_auto_joined',
] as const

export type AuditAction = typeof AUDIT_ACTIONS[number]

const sensitiveKey = /password|secret|token|cookie|session|phone/i
const safeBooleanFlags = new Set(['phoneUpdated', 'passwordUpdated'])

function validateMetadata(value: unknown, path: string): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => validateMetadata(item, `${path}[${index}]`))
    return
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (sensitiveKey.test(key) && (!safeBooleanFlags.has(key) || typeof item !== 'boolean')) {
        throw new Error(`Sensitive audit metadata key: ${path}.${key}`)
      }
      validateMetadata(item, `${path}.${key}`)
    }
  }
}

export function writeAuditEvent(db: RelayDatabase, input: {
  actorId: string
  action: AuditAction
  objectType: string
  objectId: string
  metadata?: unknown
  createdAt?: string
}): string {
  if (!(AUDIT_ACTIONS as readonly string[]).includes(input.action)) {
    throw new Error(`Unknown audit action: ${String(input.action)}`)
  }
  const metadata = input.metadata ?? {}
  validateMetadata(metadata, 'metadata')
  const metadataJson = JSON.stringify(metadata)
  if (metadataJson === undefined) throw new Error('Audit metadata must be JSON serializable')
  const id = `aud_${randomUUID()}`
  db.prepare(`
    INSERT INTO audit_events (id, actor_id, action, object_type, object_id, metadata_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, input.actorId, input.action, input.objectType, input.objectId, metadataJson, input.createdAt ?? new Date().toISOString())
  return id
}

export const audit = writeAuditEvent

export interface AuditEventDto {
  id: string
  actorId: string
  actor: { id: string; username: string; displayName: string }
  action: AuditAction
  objectType: 'user' | 'task' | 'thread'
  objectId: string
  metadata: Record<string, unknown>
  createdAt: string
}

type AuditEventRow = {
  id: string
  actorId: string
  username: string
  displayName: string
  action: AuditAction
  objectType: AuditEventDto['objectType']
  objectId: string
  metadataJson: string
  createdAt: string
}

function decodeAuditCursor(cursor: string): [string, string] {
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(cursor)) throw new Error('invalid cursor encoding')
    const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown
    if (!Array.isArray(decoded) || decoded.length !== 2 || typeof decoded[0] !== 'string' || typeof decoded[1] !== 'string' || decoded[0].length === 0 || decoded[1].length === 0) {
      throw new Error('invalid cursor payload')
    }
    return [decoded[0], decoded[1]]
  } catch {
    throw invalid('Invalid audit cursor')
  }
}

export function queryAuditEvents(db: RelayDatabase, options: {
  objectType: AuditEventDto['objectType']
  objectId?: string
  action?: AuditAction
  limit?: number
  cursor?: string
  redactMetadata?: (metadata: Record<string, unknown>, action: AuditAction) => Record<string, unknown>
}): { items: AuditEventDto[]; nextCursor: string | null } {
  const requestedLimit = options.limit ?? 50
  const limit = Number.isFinite(requestedLimit) ? Math.min(200, Math.max(1, Math.trunc(requestedLimit))) : 50
  const conditions = ['a.object_type = ?']
  const params: Array<string | number> = [options.objectType]
  if (options.objectId !== undefined) {
    conditions.push('a.object_id = ?')
    params.push(options.objectId)
  }
  if (options.action !== undefined) {
    conditions.push('a.action = ?')
    params.push(options.action)
  }
  if (options.cursor !== undefined) {
    const [createdAt, id] = decodeAuditCursor(options.cursor)
    conditions.push('(a.created_at < ? OR (a.created_at = ? AND a.id < ?))')
    params.push(createdAt, createdAt, id)
  }
  const rows = db.prepare(`
    SELECT a.id, a.actor_id AS actorId, u.username, u.display_name AS displayName,
      a.action, a.object_type AS objectType, a.object_id AS objectId,
      a.metadata_json AS metadataJson, a.created_at AS createdAt
    FROM audit_events a JOIN users u ON u.id = a.actor_id
    WHERE ${conditions.join(' AND ')}
    ORDER BY a.created_at DESC, a.id DESC
    LIMIT ?
  `).all(...params, limit + 1) as AuditEventRow[]
  const hasNext = rows.length > limit
  const page = rows.slice(0, limit)
  const items = page.map(row => {
    const metadata = JSON.parse(row.metadataJson) as Record<string, unknown>
    return {
      id: row.id,
      actorId: row.actorId,
      actor: { id: row.actorId, username: row.username, displayName: row.displayName },
      action: row.action,
      objectType: row.objectType,
      objectId: row.objectId,
      metadata: options.redactMetadata ? options.redactMetadata({ ...metadata }, row.action) : metadata,
      createdAt: row.createdAt,
    }
  })
  const last = page[page.length - 1]
  const nextCursor = hasNext && last ? Buffer.from(JSON.stringify([last.createdAt, last.id])).toString('base64url') : null
  return { items, nextCursor }
}

export function redactThreadAuditMetadata(db: RelayDatabase, actorId: string, metadata: Record<string, unknown>): Record<string, unknown> {
  const redacted = { ...metadata }
  for (const key of ['taskId', 'fromTaskId', 'toTaskId']) {
    const value = redacted[key]
    if (typeof value === 'string' && !canViewTask(db, actorId, value)) redacted[key] = '[hidden]'
  }
  return redacted
}
