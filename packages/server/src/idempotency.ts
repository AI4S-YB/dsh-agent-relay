import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { RelayDatabase } from './database.js'
import { ApiError, conflict, hashRequest } from './http.js'

export type IdempotencyProtocol = 'v1' | 'v2'

interface StoredResult {
  scope: string
  actorId: string
  requestHash: string
  httpStatus: ContentfulStatusCode
  responseJson: string
}

export function idempotentProtocol<T, S extends ContentfulStatusCode>(
  db: RelayDatabase, protocol: IdempotencyProtocol, key: string | undefined, scope: string, actorId: string, request: unknown,
  status: S, action: () => T, forReplay: (body: T) => unknown = body => body,
  restore: (receipt: unknown) => T = receipt => receipt as T,
): { body: T; status: S; replayed: boolean } {
  return db.transaction(() => {
    const requestHash = key === undefined ? '' : hashRequest(request)
    if (key !== undefined) {
      const stored = db.prepare<[IdempotencyProtocol, string], StoredResult>(`
        SELECT scope, actor_id AS actorId, request_hash AS requestHash,
          http_status AS httpStatus, response_json AS responseJson
        FROM idempotency_keys WHERE protocol = ? AND key = ?
      `).get(protocol, key)
      if (stored) {
        if (stored.scope !== scope || stored.actorId !== actorId || stored.requestHash !== requestHash) {
          throw conflict('Idempotency-Key already used with a different request')
        }
        if (stored.httpStatus === 410) {
          const { error } = JSON.parse(stored.responseJson)
          throw new ApiError(410, error.code, error.message)
        }
        return { body: restore(JSON.parse(stored.responseJson)), status: stored.httpStatus as S, replayed: true }
      }
    }
    const body = action()
    if (key !== undefined) {
      const at = new Date().toISOString()
      db.prepare(`
        INSERT INTO idempotency_keys
          (protocol, key, scope, actor_id, request_hash, status, http_status, response_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'complete', ?, ?, ?, ?)
      `).run(protocol, key, scope, actorId, requestHash, status, JSON.stringify(forReplay(body)), at, at)
    }
    return { body, status, replayed: false }
  }).immediate()
}

export function idempotent<T, S extends ContentfulStatusCode>(
  db: RelayDatabase, key: string | undefined, scope: string, actorId: string, request: unknown,
  status: S, action: () => T, forReplay: (body: T) => T = body => body,
): { body: T; status: S; replayed: boolean } {
  return idempotentProtocol(db, 'v1', key, scope, actorId, request, status, action, forReplay)
}
