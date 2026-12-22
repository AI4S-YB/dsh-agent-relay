import { randomUUID } from 'node:crypto'
import type { RelayDatabase } from './database.js'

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
