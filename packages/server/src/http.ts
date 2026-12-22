import { createHash } from 'node:crypto'
import type { Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { z } from 'zod'

export class ApiError extends Error {
  constructor(readonly status: ContentfulStatusCode, readonly code: string, message: string, readonly details?: unknown) {
    super(message)
  }
}

export const notFound = () => new ApiError(404, 'not_found', 'Resource not found')
export const invalid = (message: string) => new ApiError(400, 'invalid_request', message)
export const conflict = (message: string) => new ApiError(409, 'conflict', message)
export const unauthorized = (message = 'Authentication required') => new ApiError(401, 'unauthorized', message)
export const forbidden = (message = 'Forbidden') => new ApiError(403, 'forbidden', message)

export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    const details = parsed.error.issues.map(({ code, path, message }) => ({ code, path, message }))
    throw new ApiError(400, 'invalid_request', 'Request validation failed', details)
  }
  return parsed.data
}

export async function jsonInput<T>(c: Context, schema: z.ZodType<T>) {
  if (c.req.header('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new ApiError(415, 'unsupported_media_type', 'Expected application/json')
  }
  const raw: unknown = await c.req.json().catch(() => { throw invalid('Invalid JSON') })
  return { body: parse(schema, raw), raw }
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

// Serialize object keys in a stable order while preserving array order and JSON property names.
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  if (value !== null && typeof value === 'object') {
    return '{' + Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, item]) => JSON.stringify(key) + ':' + canonicalJson(item)).join(',') + '}'
  }
  return JSON.stringify(value)
}

export function idempotencyKey(c: Context, required = false): string | undefined {
  const key = c.req.header('Idempotency-Key')
  if (key === undefined && !required) return undefined
  if (!key || !/^[!-~]{1,200}$/.test(key)) throw invalid('Provide a valid Idempotency-Key')
  return key
}

export function hashRequest(body: unknown): string {
  return sha256(canonicalJson(body))
}
